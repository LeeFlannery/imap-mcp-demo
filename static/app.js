// Calls /mcp directly, so the messages shown are the ones really exchanged.
const $ = (id) => document.getElementById(id);

const SAMPLES = [
  ["What's unread across every account?", "list_emails", { unread_only: true }],
  ["Find the hosting invoices", "search_emails", { query: "invoice" }],
  ["Did I ever answer Sam about the lease?", "search_emails", { query: "lease renewal" }],
  ["Which mailboxes can you reach?", "list_accounts", {}],
  ["Can a query smuggle in a DELETE?", "search_emails", { query: "lease\r\nA1 DELETE INBOX" }],
];

let nextId = 1;
let running = 0;

/** Make an element. Mail text only ever goes in as text, never as HTML. */
function el(tag, props = {}, ...children) {
  const node = Object.assign(document.createElement(tag), props);
  node.append(...children);
  return node;
}

async function post(url, body, recording) {
  const headers = { "Content-Type": "application/json", Accept: "application/json, text/event-stream" };
  if (recording) headers["X-Recording"] = recording;
  return read(await fetch(url, { method: "POST", headers, body: body && JSON.stringify(body) }));
}

async function read(reply) {
  const data = await reply.json().catch(() => null);
  if (!reply.ok) {
    const why = data?.error?.message ?? data?.error;
    throw new Error(typeof why === "string" ? why : `The server answered ${reply.status}.`);
  }
  return data;
}

const rpc = (method, params) => ({ jsonrpc: "2.0", id: nextId++, method, params });

async function callTool(name, args) {
  const turn = ++running;
  const request = rpc("tools/call", { name, arguments: args });
  $("answer").setAttribute("aria-busy", "true");
  const recording = newRecording();
  const start = performance.now();
  let response, failure;
  try {
    response = await post("/mcp", request, recording);
  } catch (e) {
    failure = e;
  }
  if (turn !== running) return; // a newer call has taken over
  $("answer").setAttribute("aria-busy", "false");
  $("answer").replaceChildren(failure ? errorBox(failure.message) : answer(name, response));
  $("returned").hidden = Boolean(failure);
  $("call").textContent = `${name}(${JSON.stringify(args)})`;
  $("json").textContent = failure ? "" : returned(response);
  $("json").scrollTop = 0;
  $("wire").hidden = false;
  $("request").textContent = JSON.stringify(request, null, 2);
  $("response").textContent = failure ? failure.message : JSON.stringify(response, null, 2);
  $("timing").textContent = `${Math.round(performance.now() - start)} ms`;
  await showInside(recording, () => turn === running);
}

// The two windows beside the tools. The page makes up an id for each request,
// then asks for the mailbox and that request's conversation.
const newRecording = () => crypto.randomUUID().replaceAll("-", "");

let mailbox = [];
let shown = "personal";
let conversation = null;
let showAll = false;

async function showInside(recording, current) {
  let view;
  try {
    view = await read(await fetch(`/api/view/${recording}`));
  } catch (e) {
    if (current()) $("term").replaceChildren(errorBox(e.message));
    return;
  }
  if (!current()) return;
  mailbox = view.mailbox;
  showMailbox();
  conversation = view.conversation;
  showConversation();
}

// By default the terminal keeps the lines that matter and drops the
// housekeeping: greetings, capability lists, command tags and timings.
const COMMANDS = /^\S+ ((?:UID )?(LOGIN|EXAMINE|SELECT|SEARCH|FETCH|STORE|EXPUNGE)\b.*)$/;
const TELLING_REPLIES = ["LOGIN", "EXAMINE", "SELECT", "STORE", "EXPUNGE"];

function mainLines(lines) {
  let command;
  return lines.flatMap((line) => {
    if (line.who === "!") return line.text.endsWith("more lines of this message") ? [] : [line];
    if (line.who === "C") {
      const [, text, verb] = COMMANDS.exec(line.text) ?? [];
      command = verb;
      return text && !text.includes("BODYSTRUCTURE") ? [{ ...line, text }] : [];
    }
    if (/^\* SEARCH|^\* \d+ FETCH \(UID \d+ FLAGS \([^)]*\)\)$|^Subject: /.test(line.text)) return [line];
    const reply = /^[A-Z]+\d+ ((?:OK|NO|BAD) .*?)(?: \([\d.+ secs]+\)\.)?$/.exec(line.text);
    const telling = reply && (TELLING_REPLIES.includes(command) || !reply[1].startsWith("OK"));
    return telling ? [{ ...line, text: reply[1] }] : [];
  });
}

function showConversation() {
  const all = conversation ?? [];
  const lines = showAll ? all : mainLines(all);
  let focus;
  const rows = lines.map((line) => {
    const row = el(
      "div",
      { className: { C: "c", S: "s", "!": "n" }[line.who], title: `${line.ms} ms` },
      el("span", { textContent: { C: ">", S: "<", "!": "#" }[line.who] }),
      el("span", { className: "text", textContent: line.text }),
    );
    if (line.focus) focus = row;
    return row;
  });
  const none = conversation
    ? "imap-mcp refused this before anything reached the mail server."
    : "This request wasn't recorded.";
  $("term").replaceChildren(...(rows.length ? rows : [el("p", { textContent: none })]));
  $("term").scrollTop = focus ? focus.offsetTop - $("term").offsetTop : 0;
  $("term-all").hidden = !all.length;
  $("term-all").textContent = showAll ? "Show less" : `All ${all.length} lines`;
  $("term-all").setAttribute("aria-pressed", String(showAll));
}

$("term-all").addEventListener("click", () => {
  showAll = !showAll;
  showConversation();
});

function showMailbox() {
  $("tabs").replaceChildren(
    ...mailbox.map((a) => {
      const tab = el("button", { type: "button", textContent: a.account, title: a.email });
      tab.setAttribute("aria-pressed", String(a.account === shown));
      tab.addEventListener("click", () => {
        shown = a.account;
        showMailbox();
        [...$("tabs").children].find((t) => t.textContent === shown).focus();
      });
      return tab;
    }),
  );
  const account = mailbox.find((a) => a.account === shown);
  const all = account.folders.flatMap((f) => f.messages);
  $("count").textContent = `${all.length} messages, ${all.filter((m) => m.unread).length} unread.`;
  $("box").replaceChildren(
    ...account.folders.flatMap((folder) => [
      el("h3", { textContent: folder.name }),
      el("ul", {}, ...folder.messages.map(storedMessage)),
    ]),
  );
}

const storedMessage = (m) =>
  el(
    "li",
    { className: m.unread ? "unread" : "" },
    el("span", { className: "subject", textContent: m.subject }),
    el("span", { className: "state", textContent: m.deleted ? "deleted" : m.unread ? "unread" : "read" }),
    el("span", { className: "file", textContent: m.file }),
  );

// get_email answers in text only.
const resultData = (result) =>
  result.structuredContent?.result ?? JSON.parse(result.content[0].text);

/** The tool's own result, without the MCP message around it. */
function returned(response) {
  const { result, error } = response;
  if (!result) return JSON.stringify(error, null, 2);
  if (result.isError) return result.content.map((c) => c.text).join("\n");
  return JSON.stringify(resultData(result), null, 2);
}

const errorBox = (text) => el("p", { className: "error", textContent: text });

function answer(tool, response) {
  const result = response.result;
  if (!result) return errorBox(response.error?.message ?? "No result.");
  if (result.isError) return errorBox(result.content.map((c) => c.text).join("\n"));
  const data = resultData(result);
  if (tool === "list_emails" || tool === "search_emails") return mailList(data);
  if (tool === "get_email" && !data.error) return message(data);
  if (tool === "list_accounts") {
    return simpleList(data.map((a) => `${a.label}, ${a.email}: ${a.status}`));
  }
  if (Array.isArray(data)) return simpleList(data);
  return data.error ? errorBox(data.error) : el("pre", { textContent: JSON.stringify(data, null, 2) });
}

const simpleList = (items) =>
  el("ul", {}, ...items.map((text) => el("li", { textContent: text })));

const day = (iso) =>
  iso ? new Date(iso).toLocaleDateString(undefined, { month: "short", day: "numeric" }) : "";

function mailList(rows) {
  if (!rows.length) return el("p", { textContent: "No matching mail." });
  return el("ul", { className: "mail" }, ...rows.map(mailRow));
}

function mailRow(r) {
  if (r.error) {
    const row = el("div", { className: "problem", textContent: `${r.account}: ${r.error}` });
    if (r.account === "old-isp") {
      const why = "This account is down on purpose. The others still answer.";
      row.append(el("span", { className: "snippet", textContent: why }));
    }
    return el("li", {}, row);
  }
  const files = r.attachments?.length ? ` (${r.attachments.map((a) => a.filename).join(", ")})` : "";
  const button = el(
    "button",
    { type: "button", className: r.unread ? "unread" : "" },
    el("span", { className: "where", textContent: `${r.account} ${r.folder}` }),
    el(
      "span",
      { className: "what" },
      el("span", { className: "subject", textContent: r.subject }),
      el("span", { className: "snippet", textContent: `${r.from}${files}: ${r.snippet}` }),
    ),
    el("time", { dateTime: r.date ?? "", textContent: day(r.date) }),
  );
  button.addEventListener("click", () => {
    press(null);
    callTool("get_email", { account: r.account, id: r.id, folder: r.folder });
  });
  return el("li", {}, button);
}

function message(m) {
  const files = m.attachments.map((a) => `${a.filename} (${a.size} bytes)`).join(", ");
  return el(
    "article",
    { className: "message" },
    el("h3", { textContent: m.subject }),
    el("div", { className: "hint", textContent: `From ${m.from} to ${m.to.join(", ")}, ${day(m.date)}` }),
    el("div", {
      className: "hint",
      textContent: m.unread ? "Still unread: opening it here changed nothing." : "Already read.",
    }),
    ...(files ? [el("div", { className: "hint", textContent: `Attached: ${files}` })] : []),
    el("div", { className: "body", textContent: m.body }),
  );
}

function press(button) {
  for (const b of $("samples").children) b.setAttribute("aria-pressed", String(b === button));
}

for (const [label, tool, args] of SAMPLES) {
  const button = el("button", { type: "button", textContent: label });
  button.addEventListener("click", () => {
    press(button);
    callTool(tool, args);
  });
  $("samples").append(button);
}

// The form is built from what the server says about its own tools.
let tools = [];

function showFields() {
  const tool = tools.find((t) => t.name === $("tool").value);
  $("tool-help").textContent = tool.description.split("\n")[0];
  const required = tool.inputSchema.required ?? [];
  $("fields").replaceChildren(
    ...Object.entries(tool.inputSchema.properties ?? {}).map(([name, schema]) => {
      const type = schema.type ?? schema.anyOf?.find((s) => s.type !== "null")?.type;
      const input = el("input", { name, required: required.includes(name) });
      input.dataset.type = type;
      input.type = type === "boolean" ? "checkbox" : type === "integer" ? "number" : "text";
      if (schema.default != null && type !== "boolean") input.value = schema.default;
      return el("label", {}, required.includes(name) ? `${name} (required)` : name, input);
    }),
  );
}

$("tool").addEventListener("change", showFields);
$("form").addEventListener("submit", (event) => {
  event.preventDefault();
  const args = {};
  for (const input of $("fields").querySelectorAll("input")) {
    if (input.dataset.type === "boolean") args[input.name] = input.checked;
    else if (input.value !== "") {
      args[input.name] = input.dataset.type === "integer" ? Number(input.value) : input.value;
    }
  }
  press(null);
  callTool($("tool").value, args);
});

$("run-checks").addEventListener("click", async () => {
  const button = $("run-checks");
  button.disabled = true;
  $("checks-summary").textContent = "Running…";
  const turn = ++running;
  const recording = newRecording();
  try {
    const results = await post("/api/checks", undefined, recording);
    const passed = results.filter((r) => r.passed).length;
    $("checks-summary").textContent = `${passed} of ${results.length} passed.`;
    $("checks").replaceChildren(
      ...results.map((r) =>
        el(
          "li",
          {},
          el("span", { className: r.passed ? "pass" : "fail", textContent: r.passed ? "Pass" : "Fail" }),
          el(
            "div",
            {},
            el("strong", { textContent: r.name }),
            el("p", { className: "hint", textContent: r.evidence }),
          ),
        ),
      ),
    );
    await showInside(recording, () => turn === running);
  } catch (e) {
    $("checks-summary").textContent = e.message;
  }
  button.disabled = false;
});

$("address").textContent = `${location.origin}/mcp`;
$("command").textContent = `claude mcp add --transport http imap-demo ${location.origin}/mcp`;
$("copy").addEventListener("click", async () => {
  try {
    await navigator.clipboard.writeText($("command").textContent);
    $("copy").textContent = "Copied";
  } catch {
    getSelection().selectAllChildren($("command"));
    $("copy").textContent = "Selected";
  }
  setTimeout(() => ($("copy").textContent = "Copy"), 2000);
});

// Start with an answer on the page instead of an empty space.
$("samples").firstElementChild.click();
post("/mcp", rpc("tools/list", {}))
  .then((reply) => {
    tools = reply.result.tools;
    $("tool").append(...tools.map((t) => el("option", { textContent: t.name })));
    showFields();
  })
  .catch(() => ($("custom").hidden = true));
