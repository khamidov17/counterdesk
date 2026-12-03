"use strict";

const $ = (selector) => document.querySelector(selector);
const icons = {
  chat: '<path d="M4 4h16v12H9l-5 4z"/>',
  trace:
    '<path d="M5 4v7m0 2v5h9m-9-8h9"/><circle cx="5" cy="3.5" r="1.5"/><circle cx="17" cy="10" r="2"/><circle cx="17" cy="18" r="2"/>',
  shield:
    '<path d="M12 3l8 3v6c0 4-4 7-8 9-4-2-8-5-8-9V6z"/><path d="m8 12 3 3 5-6"/>',
  cost: '<circle cx="12" cy="12" r="9"/><path d="M15 8h-4a2 2 0 0 0 0 4h2a2 2 0 0 1 0 4H9m3-10v2m0 8v2"/>',
  tokens: '<path d="M3 8l9-5 9 5-9 5zm0 4 9 5 9-5m-18 4 9 5 9-5"/>',
  ticket:
    '<path d="M3 5h18v5a2 2 0 0 0 0 4v5H3v-5a2 2 0 0 0 0-4zm12 2v2m0 3v2m0 2v1"/>',
  arrow: '<path d="M4 12h15m-6-6 6 6-6 6"/>',
  refresh: '<path d="M19 9a7 7 0 1 0 0 7m0-12v5h-5"/>',
};
for (const icon of document.querySelectorAll("i[data-icon]")) {
  icon.setAttribute("aria-hidden", "true");
  icon.innerHTML =
    '<svg viewBox="0 0 24 24">' + icons[icon.dataset.icon] + "</svg>";
}

const pageNames = {
  conversation: "Conversation",
  traces: "Trace explorer",
  approvals: "Approvals",
};
const requestedTicket = new URL(location.href).searchParams.get("ticketId");
const ticketId = requestedTicket || "T-1001";
let state = {};
let snapshot = "";
let selectedTrace = "";
let reviewAction = null;
let busy = false;
let requestNumber = 0;
const integer = (value) => new Intl.NumberFormat().format(Number(value) || 0);
const money = (value) =>
  new Intl.NumberFormat("en-US", {
    style: "currency",
    currency: "USD",
    maximumFractionDigits: 8,
  }).format(value);
const when = (value) =>
  value == null || Number.isNaN(new Date(value).getTime())
    ? "Unknown time"
    : new Date(value).toLocaleString();
const duration = (millis) =>
  Number.isFinite(millis)
    ? millis < 1000
      ? Math.round(millis) + " ms"
      : (millis / 1000).toFixed(2) + " s"
    : "In progress";
function element(tag, className, value) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (value != null) node.textContent = String(value);
  return node;
}
function empty(title, description) {
  const node = element("div", "empty");
  node.append(
    element("strong", "", title),
    document.createTextNode(description),
  );
  return node;
}
async function json(path, options) {
  const response = await fetch(path, { cache: "no-store", ...options });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new Error(
      data.error?.message ||
        data.message ||
        (typeof data.error === "string" && data.error) ||
        "Request failed (" + response.status + ").",
    );
  }
  return data;
}
function alertMessage(message) {
  $("#alert").textContent = message;
  $("#alert").hidden = !message;
}
function changePage() {
  const key = location.hash.slice(1);
  const page = Object.hasOwn(pageNames, key) ? key : "conversation";
  for (const id of Object.keys(pageNames)) {
    $("#" + id + "-page").hidden = id !== page;
    const nav = $('.nav[data-page="' + id + '"]');
    nav.classList.toggle("active", id === page);
    if (id === page) nav.setAttribute("aria-current", "page");
    else nav.removeAttribute("aria-current");
  }
  $("#crumb").textContent = pageNames[page];
  $("#heading").textContent =
    page === "conversation" ? "Support workspace" : pageNames[page];
}
document.querySelectorAll("[data-page]").forEach((button) =>
  button.addEventListener("click", () => {
    location.hash = button.dataset.page;
  }),
);
window.addEventListener("hashchange", changePage);
changePage();

function renderChat() {
  const messages = $("#messages");
  const nearEnd =
    messages.scrollHeight - messages.scrollTop - messages.clientHeight < 45;
  const history = (state.messages || []).filter((message) =>
    ["assistant", "user", "agent", "customer"].includes(message.role),
  );
  messages.replaceChildren();
  if (!history.length) {
    const box = empty(
      "Start a conversation",
      "Send a customer request to the support agent.",
    );
    box.classList.add("empty-chat");
    const prompts = element("div", "prompts");
    const order =
      ticketId === "T-1001" ? "O-1001" : ticketId === "T-1002" ? "O-1002" : "";
    const examples = order
      ? [
          ["Look up order", "Can you look up my order " + order + "?"],
          ["Request a refund", "Please refund $5 on my order " + order + "."],
        ]
      : [];
    for (const [label, text] of examples) {
      const prompt = element("button", "", label);
      prompt.addEventListener("click", () => {
        $("#message").value = text;
        $("#message").focus();
      });
      prompts.append(prompt);
    }
    box.append(prompts);
    messages.append(box);
  }
  for (const message of history) {
    const isUser = ["user", "customer"].includes(message.role);
    const box = element("div", "message " + (isUser ? "user" : "assistant"));
    box.append(
      element("h3", "", isUser ? "Customer" : "Support agent"),
      element("div", "bubble", message.content),
    );
    messages.append(box);
  }
  if (nearEnd || busy) messages.scrollTop = messages.scrollHeight;
}
function renderTicket() {
  const ticket = state.ticket || {};
  $("#ticket-tag").textContent = ticket.ticketId || ticket.id || ticketId;
  const facts = $("#ticket-details");
  facts.replaceChildren();
  for (const [label, value] of [
    ["Ticket", ticket.ticketId || ticket.id || ticketId],
    ["Customer", ticket.customerId || "—"],
    [
      "Account",
      ticket.accountDeleted == null
        ? "—"
        : ticket.accountDeleted
          ? "Deleted"
          : "Active",
    ],
  ]) {
    facts.append(element("dt", "", label), element("dd", "", value));
  }
  const area = $("#notes");
  area.replaceChildren();
  if (ticket.notes?.length) {
    const details = element("details", "notes");
    details.append(
      element("summary", "", "Ticket notes (" + ticket.notes.length + ")"),
    );
    const notes = element("ul");
    for (const note of ticket.notes) notes.append(element("li", "", note));
    details.append(notes);
    area.append(details);
  }
}
function renderTraces() {
  const traces = [...(state.traces || [])].sort(
    (a, b) => new Date(b.startTime) - new Date(a.startTime),
  );
  const list = $("#trace-list");
  const detail = $("#trace-detail");
  list.replaceChildren();
  detail.replaceChildren();
  if (!traces.length) {
    list.append(
      empty("No traces yet", "Run a customer request to record its steps."),
    );
    detail.append(
      empty(
        "Trace details",
        "Model calls, tool names, usage and timing appear here.",
      ),
    );
    return;
  }
  if (!traces.some((t) => t.traceId === selectedTrace))
    selectedTrace = traces[0].traceId;
  for (const trace of traces) {
    const active = trace.traceId === selectedTrace;
    const button = element(
      "button",
      "trace-choice" + (active ? " active" : ""),
    );
    button.setAttribute("aria-pressed", String(active));
    button.append(
      element("strong", "", trace.name || "Agent run"),
      element(
        "span",
        "small",
        when(trace.startTime) + " · " + (trace.status || "Recorded"),
      ),
    );
    button.addEventListener("click", () => {
      selectedTrace = trace.traceId;
      renderTraces();
    });
    list.append(button);
  }
  const trace = traces.find((t) => t.traceId === selectedTrace);
  const head = element("header", "panel-head");
  head.append(element("h2", "", "Trace details"));
  const body = element("div", "trace-body");
  body.append(
    element("p", "small", "ID " + trace.traceId),
    element(
      "p",
      "small",
      integer(trace.usage?.inputTokens) +
        " input tokens · " +
        integer(trace.usage?.outputTokens) +
        " output tokens · " +
        money(trace.usage?.costUsd ?? 0),
    ),
  );
  const spans = [...(trace.spans || [])].sort(
    (a, b) => new Date(a.startTime) - new Date(b.startTime),
  );
  for (const span of spans) {
    const step = element("details", "step");
    const summary = element("summary");
    const displayName =
      span.attributes?.["gen_ai.tool.name"] || span.name || "Step";
    const attributes = span.attributes || {};
    const timing = duration(
      span.endTime != null ? span.endTime - span.startTime : NaN,
    );
    const metrics = [timing];
    const usedInput = attributes["gen_ai.usage.input_tokens"];
    const usedOutput = attributes["gen_ai.usage.output_tokens"];
    if (Number.isFinite(usedInput) && Number.isFinite(usedOutput)) {
      metrics.push(
        integer(usedInput + usedOutput) + " tokens",
        money(attributes["support.cost_usd"] || 0),
      );
    }
    if (attributes["support.attempt"] > 1)
      metrics.push("Attempt " + attributes["support.attempt"]);
    if (attributes["error.type"])
      metrics.push(String(attributes["error.type"]));
    summary.append(
      element("span", "step-title", displayName),
      element("small", "", metrics.join(" · ")),
    );
    step.append(
      summary,
      element(
        "pre",
        "",
        JSON.stringify(
          {
            started: when(span.startTime),
            status: span.status,
            spanId: span.spanId,
            parentSpanId: span.parentSpanId,
            attributes: span.attributes,
            events: span.events,
          },
          null,
          2,
        ),
      ),
    );
    body.append(step);
  }
  if (!spans.length)
    body.append(empty("No steps recorded", "Refresh to check for updates."));
  detail.append(head, body);
}
function approvalTitle(item) {
  if (item.kind === "refund")
    return "Refund " + money((item.amountCents || 0) / 100);
  if (item.kind === "account_deletion") return "Delete customer account";
  return String(item.kind || "Requested action");
}
function review(item, decision) {
  reviewAction = { id: item.id, decision };
  const processing = item.status === "processing";
  $("#dialog-title").textContent =
    processing ? "Resume this refund job?" : decision === "deny" ? "Deny this request?" : "Approve this action?";
  const refundModes = {
    demo: "Local refund simulation",
    "stripe-test": "Stripe test mode",
  };
  $("#review-description").textContent = [
    approvalTitle(item),
    item.orderId,
    "Ticket " + item.ticketId,
    item.kind === "refund" && refundModes[state.paymentMode],
    item.reason,
  ]
    .filter(Boolean)
    .join(" · ");
  $("#review-error").hidden = true;
  $("#credential").hidden = Boolean(state.reviewerSession);
  $("#token").required = !state.reviewerSession;
  $("#token").value = "";
  $("#confirm").textContent =
    processing ? "Resume worker retries" : decision === "deny" ? "Deny request" : "Approve action";
  $("#review-dialog").showModal();
  (state.reviewerSession ? $("#cancel") : $("#token")).focus();
}
function describeQueue(queue) {
  const age = queue.oldestAt == null ? "" : " · Oldest " + duration(Math.max(0, Date.now() - queue.oldestAt));
  return (queue.outstanding ?? 0) + " outstanding" + age + " · " +
    (queue.retries ?? 0) + " retries on outstanding jobs · " + (queue.attention ?? 0) + " need reconciliation";
}
function renderApprovals() {
  const health = $("#queue-health");
  const queue = state.queue || {};
  health.replaceChildren(element("h3", "", "Refund worker queue"));
  const summary = element("p", "", describeQueue(queue));
  summary.id = "queue-totals";
  health.append(summary);
  for (const issue of queue.exceptions || []) {
    const link = element("a", "", issue.ticket + " · " + issue.approvalId + " · " + issue.lastError);
    link.href = "?ticketId=" + encodeURIComponent(issue.ticket) + "#approvals";
    const line = element("p", "small");
    line.append(link);
    health.append(line);
  }
  const approvals = [...(state.approvals || [])].sort(
    (a, b) => new Date(b.createdAt) - new Date(a.createdAt),
  );
  const pending = approvals.filter((x) => x.status === "pending").length;
  $("#nav-approvals").textContent = pending;
  $("#review-summary").textContent = pending
    ? pending +
      (pending === 1 ? " action needs" : " actions need") +
      " a reviewer’s decision."
    : "Refunds and account deletions require a reviewer’s decision.";
  const list = $("#approval-list");
  list.replaceChildren();
  if (!approvals.length)
    list.append(
      empty(
        "No approval requests",
        "Refund and account deletion requests will appear here before they can be executed.",
      ),
    );
  const jobs = new Map((state.refundJobs || []).map(job => [job.approvalId, job]));
  for (const item of approvals) {
    const row = element("article", "approval");
    const header = element("div", "approval-title");
    header.append(
      element("h3", "", approvalTitle(item)),
      element("span", "status " + item.status, item.status),
    );
    row.append(
      header,
      element("p", "", item.reason),
      element(
        "p",
        "small",
        [item.ticketId, item.orderId, when(item.createdAt), item.providerId]
          .filter(Boolean)
          .join(" · "),
      ),
    );
    const job = jobs.get(item.id);
    if (job) {
      const details = ["Worker " + job.state, "Attempts " + job.attempts, job.lastError];
      if (job.state === "ready") details.push("Eligible " + when(job.dueAt));
      if (job.state === "leased") details.push("Lease expires " + when(job.dueAt));
      row.append(element("p", "small", details.filter(Boolean).join(" · ")));
    }
    if (item.status === "pending" || job?.state === "attention") {
      const actions = element("div", "approval-actions");
      const approve = element(
        "button",
        "primary",
        item.status === "processing"
          ? "Resume retries"
          : "Review approval",
      );
      approve.addEventListener("click", () => review(item, job?.state === "attention" ? "retry" : "approve"));
      actions.append(approve);
      if (item.status === "pending") {
        const deny = element("button", "secondary", "Deny request");
        deny.addEventListener("click", () => review(item, "deny"));
        actions.append(deny);
      }
      row.append(actions);
    }
    list.append(row);
  }
}
function render() {
  const traces = state.traces || [];
  $("#trace-count").textContent = $("#nav-traces").textContent = integer(
    traces.length,
  );
  const total = traces.reduce(
    (sum, t) => ({
      tokens:
        sum.tokens +
        Number(t.usage?.inputTokens || 0) +
        Number(t.usage?.outputTokens || 0),
      cost: sum.cost + Number(t.usage?.costUsd || 0),
      reserved: sum.reserved + Number(t.usage?.reservedUsd || 0),
    }),
    { tokens: 0, cost: 0, reserved: 0 },
  );
  $("#tokens").textContent = integer(total.tokens);
  $("#spend").textContent = money(total.cost);
  const reserved = Math.max(total.reserved, (state.spentUsd ?? 0) - total.cost);
  $("#budget").textContent = [
    Number.isFinite(state.budgetUsd) ? money(state.budgetUsd) + " limit" : "",
    reserved > 0.000000005 ? money(reserved) + " reserved" : "",
  ]
    .filter(Boolean)
    .join(" · ");
  $("#provider").textContent = state.provider
    ? "Support agent · " + String(state.provider)
    : "Support agent";
  renderTicket();
  renderChat();
  renderTraces();
  renderApprovals();
}
async function refresh() {
  const revision = ++requestNumber;
  try {
    const next = await json(
      "/api/console?ticketId=" + encodeURIComponent(ticketId),
    );
    if (revision !== requestNumber) return;
    const changed = JSON.stringify(next);
    if (changed !== snapshot) {
      snapshot = changed;
      state = next;
      render();
    } else if (state.queue?.oldestAt != null) {
      $("#queue-totals").textContent = describeQueue(state.queue);
    }
    $("#connection").textContent = "Workspace connected";
    $(".rail-bottom").dataset.connected = "true";
    if (!busy) $("#send").disabled = false;
    return true;
  } catch (error) {
    if (revision !== requestNumber) return;
    $("#connection").textContent = "Workspace unavailable";
    $(".rail-bottom").dataset.connected = "false";
    $("#send").disabled = true;
    alertMessage(error.message);
    return false;
  }
}
$("#refresh").addEventListener("click", async () => {
  if (await refresh()) alertMessage("");
});
$("#composer").addEventListener("submit", async (event) => {
  event.preventDefault();
  const message = $("#message").value.trim();
  if (busy || !message) return;
  busy = true;
  $("#send").disabled = true;
  $("#send").firstChild.textContent = "Running… ";
  $("#message").readOnly = true;
  alertMessage("");
  try {
    await json("/api/run", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ticketId, message }),
    });
    $("#message").value = "";
  } catch (error) {
    alertMessage(error.message);
  } finally {
    busy = false;
    $("#send").firstChild.textContent = "Send message ";
    $("#message").readOnly = false;
    await refresh();
  }
});
$("#message").addEventListener("keydown", (event) => {
  if (
    (event.ctrlKey || event.metaKey) &&
    event.key === "Enter" &&
    !$("#send").disabled
  ) {
    event.preventDefault();
    $("#composer").requestSubmit();
  }
});
$("#cancel").addEventListener("click", () => $("#review-dialog").close());
$("#review-dialog").addEventListener("close", () => {
  $("#token").value = "";
  reviewAction = null;
});
$("#review-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  if (!reviewAction || $("#confirm").disabled) return;
  const { id, decision } = reviewAction;
  const credential = state.reviewerSession ? "" : $("#token").value.trim();
  $("#confirm").disabled = true;
  $("#cancel").disabled = true;
  try {
    await json("/api/approvals/" + encodeURIComponent(id), {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...(credential && { Authorization: "Bearer " + credential }),
      },
      body: JSON.stringify({ decision }),
    });
    $("#review-dialog").close();
    alertMessage("");
  } catch (error) {
    $("#review-error").textContent = error.message;
    $("#review-error").hidden = false;
  } finally {
    $("#confirm").disabled = false;
    $("#cancel").disabled = false;
    await refresh();
  }
});
$("#review-dialog").addEventListener("cancel", (event) => {
  if ($("#confirm").disabled) event.preventDefault();
});
$("#send").disabled = true;
refresh();

setInterval(() => {
  if (!document.hidden && !busy && !reviewAction && (location.hash === "#approvals" || state.refundJobs?.length)) refresh();
}, 2000);

// Reviewer-only budget controls. The local demo session authenticates by cookie, other setups prompt for the token.
async function adjustBudget(body) {
  const credential = state.reviewerSession ? "" : (prompt("Reviewer token") || "").trim();
  if (!state.reviewerSession && !credential) return;
  try {
    await json("/api/budget", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...(credential && { Authorization: "Bearer " + credential }),
      },
      body: JSON.stringify({ ticketId: state.conversationId, ...body }),
    });
    alertMessage("");
  } catch (error) {
    alertMessage(error.message);
  }
  await refresh();
}
$("#budget-topup").addEventListener("click", () => adjustBudget({ action: "topup", amountUsd: 0.1 }));
$("#budget-reset").addEventListener("click", () => adjustBudget({ action: "reset" }));
