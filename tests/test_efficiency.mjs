import test from "node:test";
import assert from "node:assert/strict";
import { renderMarkdown, normalizeArtifacts, renderWatchRows, watchDisplay } from "../static/rich-content.mjs";
import { applyBoardEvents, completedPage, loadBoard, timelinePage } from "../static/board-data.mjs";
import { jobIconAsset, sanitizeCustomIconsMap, timelineRows } from "../static/view-model.mjs";

test("Markdown renders the supported blocks and inline styles, with safe links", () => {
  const html = renderMarkdown([
    "# First", "## Second", "### Third", "#### Fourth", "- **bold**", "- *emphasis*",
    "1. numbered", "> quote", "`inline`", "```js", "<script>alert(1)</script>", "```",
    "[ref](https://example.test/current_(draft)?x=1&y=2)", "(https://example.test/path_(part)).",
    "[bad](javascript:alert(1))", "<img src=x onerror=alert(1)>",
  ].join("\n"));
  for (const tag of ["h1", "h2", "h3", "h4", "ul", "ol", "li", "blockquote", "strong", "em", "pre", "code"]) {
    assert.ok(html.includes(`<${tag}>`), tag);
  }
  assert.match(html, /href="https:\/\/example\.test\/current_\(draft\)\?x=1&amp;y=2"/);
  assert.match(html, /href="https:\/\/example\.test\/path_\(part\)"/);
  assert.match(html, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
  assert.match(html, /&lt;img src=x onerror=alert\(1\)&gt;/);
  assert.doesNotMatch(html, /href="javascript:|<script|<img/);
});

test("Project Artifacts resolve by ID and link Markdown by ID, URI, path and title", () => {
  const artifacts = normalizeArtifacts(["art-check", "art-pr", "art-design", "art-bad", "art-missing", "art-check"], [
    { record: { id: "art-check", title: "Checks", uri: "reports/check.md", kind: "file" } },
    { id: "art-pr", title: "PR review", uri: "https://example.test/pr/9", kind: "pr" },
    { id: "art-design", title: "設計メモ", uri: "file:///reports/draft%20one.md", kind: "report", summary: "Draft", status: "replaced" },
    { id: "art-bad", title: "bad", uri: "javascript:alert(1)" },
  ]);
  assert.equal(artifacts.length, 4);
  assert.equal(artifacts[0].local, true);
  assert.equal(artifacts[1].label, "PR review");
  assert.equal(artifacts[2].kind, "report");
  assert.equal(artifacts[2].summary, "Draft");
  assert.equal(artifacts[2].status, "replaced");
  const html = renderMarkdown(
    "設計メモ / /reports/draft one.md / `reports/check.md` / [preview](file:///reports/draft%20one.md) / PR review / bad / art-check", artifacts,
  );
  assert.equal([...html.matchAll(/data-artifact="2"/g)].length, 3);
  assert.match(html, /data-artifact="0"><code>reports\/check\.md<\/code>/);
  assert.match(html, /href="https:\/\/example\.test\/pr\/9" target="_blank" rel="noopener noreferrer">PR review/);
  assert.doesNotMatch(html, /href="javascript:/);
});

test("Watch panel renders GitHub link, condition, ownership and source, with escaped labels", () => {
  const watch = {
    id: "watch-sample", kind: "github_pr", target: "team/repo#42",
    match: "checks < passed", status: "active", source: "run_wait", ticket: "tkt-test",
  };
  assert.equal(watchDisplay(watch).badge, "Watching PR #42");
  const html = renderWatchRows([watch], item => ({ ticketId: item.ticket, ticketTitle: "Review <draft>" }));
  assert.match(html, /href="https:\/\/github\.com\/team\/repo\/pull\/42"/);
  assert.match(html, /team\/repo #42/);
  assert.match(html, /data-watch-jump="Ticket" data-watch-id="watch-sample">Ticket Review &lt;draft&gt;/);
  assert.match(html, /checks &lt; passed/);
  assert.match(html, /active · run_wait/);
  assert.doesNotMatch(renderWatchRows([{ ...watch, url: "javascript:alert(1)", target: "unlinked" }], () => ({})),
    /href="javascript:/);
});

test("board is preferred and event batches refresh only affected work and watches", async () => {
  const record = (id, values = {}) => ({ record: { id, ...values } });
  const task = record("tsk-sample", { status: "doing" });
  const ticket = record("tkt-sample", { task: "tsk-sample", title: "Before" });
  const job = record("job-sample");
  const project = record("pj-sample");
  const watch = { id: "watch-test", status: "active" };
  const calls = [];
  const api = async (method, params) => {
    calls.push([method, params]);
    switch (method) {
      case "project.board":
        return { project, tasks: [{ task, tickets: [{ ticket, jobs: [job] }] }],
          knowledge: [{ id: "knowledge-one", summary: "Text" }], completed: 0, canceled: 0, cursor: 8 };
      case "artifact.list":
      case "finding.list": return { items: [] };
      case "ticket.get":
        return record(params.id, { task: "tsk-sample", title: "Changed" });
      case "job.list": return { items: [job] };
      case "task.get": return task;
      case "watch.list": return { items: [watch] };
      default: assert.fail(`Unexpected RPC ${method}`);
    }
  };
  const { board, lightweight } = await loadBoard(api, "pj-sample");
  assert.equal(lightweight, true);
  assert.deepEqual(calls, [
    ["project.board", { id: "pj-sample" }], ["artifact.list", { parent: "pj-sample" }], ["finding.list", { project: "pj-sample" }],
  ]);
  assert.equal(board.knowledge[0].record.id, "knowledge-one");
  const updated = await applyBoardEvents(api, board, {
    cursor: 10, events: [
      { target: "job-sample", event: "status.changed", project: "pj-sample" },
      { target: "tkt-sample", event: "record.updated", project: "pj-sample" },
      { target: "tsk-other", event: "record.updated", project: "pj-other" },
    ],
  });
  assert.equal(updated.board.cursor, 10);
  assert.equal(updated.board.tasks[0].tickets[0].ticket.record.title, "Changed");
  assert.deepEqual(updated.board.watches, [watch]);
  assert.deepEqual(calls.map(([method]) => method),
    ["project.board", "artifact.list", "finding.list", "ticket.get", "job.list", "task.get", "watch.list"]);
  assert.equal(board.tasks[0].tickets[0].ticket.record.title, "Before");
});

test("only missing board method falls back and lazy page calls use Core cursors", async () => {
  const calls = [];
  const api = async (method, params) => {
    calls.push([method, params]);
    if (method === "project.board") throw Object.assign(new Error("old Core"), { code: -32601 });
    return { items: [], cursor: 9 };
  };
  const { lightweight } = await loadBoard(api, "pj-sample");
  assert.equal(lightweight, false);
  await completedPage(api, "pj-sample", "tsk-last");
  await timelinePage(api, "pj-sample", 6);
  assert.deepEqual(calls, [
    ["project.board", { id: "pj-sample" }],
    ["project.snapshot", { id: "pj-sample" }],
    ["task.list", { project: "pj-sample", status: ["completed", "canceled"], summary: true, limit: 30, cursor: "tsk-last" }],
    ["timeline.list", { project: "pj-sample", paginated: true, limit: 50, before_cursor: 6 }],
  ]);
  await assert.rejects(loadBoard(async () => { throw new Error("Offline"); }, "pj-sample"), /Offline/);
});

test("Core raster icon sources render as images while the local store keeps its source policy", () => {
  const src = "https://example.test/icon.png";
  assert.deepEqual(sanitizeCustomIconsMap({ deploy: { src } }), {});
  assert.equal(jobIconAsset("deploy", { deploy: { src, core: true } }).renderMode, "img");
  assert.equal(jobIconAsset("deploy", { deploy: { src: "javascript:alert(1)", core: true } }).key, "job");
});

test("arbitrary declared Watch IDs refresh the current panel on external change", async () => {
  const board = {
    project: { record: { id: "pj-sample" } }, tasks: [], knowledge: [], watches: [], cursor: 2,
  };
  for (const id of ["external-pr-review", "tkt-review", "tsk-review", "icon-review", "run-review", "a".repeat(32)]) {
    const watch = { id, kind: "github_pr", target: "team/repo#7", status: "active" };
    const call = async (method, params) => {
      assert.equal(method, "watch.list");
      assert.deepEqual(params, { project: "pj-sample" });
      return { items: [watch] };
    };
    const result = await applyBoardEvents(call, board, { cursor: 3, events: [
      { target: watch.id, event: "record.created", project: "pj-sample" },
    ] });
    assert.deepEqual(result.board.watches, [watch]);
  }
  assert.equal(watchDisplay({ kind: "github_ci", target: "team/repo#7" }).url,
    "https://github.com/team/repo/actions");
});

test("paginated history displays Job transitions after the parent Task leaves the board", () => {
  const snapshot = { tasks: [], timeline: [{
    id: 3, event: "status.changed", kind: "job", target: "job-terminal", timestamp: "2024-01-01T00:00:00Z",
    from: { record: { status: "doing" } },
    to: { record: { title: "Archived Job", status: "completed" } },
  }] };
  const [entry] = timelineRows(snapshot, { includeUnmappedJobs: true });
  assert.equal(entry.title, "Archived Job");
  assert.equal(entry.jobId, "job-terminal");
  assert.equal(entry.status, "completed");
  assert.equal(entry.canOpen, true);
});

test("board diffs keep terminal counts and Project records current without loading terminal Tasks", async () => {
  const project = { record: { id: "pj-sample" } };
  const board = {
    project, completed: 1, canceled: 0, knowledge: [], watches: [], cursor: 4,
    tasks: [{ task: { record: { id: "tsk-open", status: "doing" } }, tickets: [] }],
  };
  const artifact = { record: { id: "art-first", title: "Review", uri: "review.md" } };
  const finding = { record: { id: "fnd-first", summary: "Review issue" } };
  const events = [
    { id: 5, target: "tsk-purged", event: "record.deleted", status: "completed" },
    { id: 6, target: "tsk-done", event: "record.deleted", status: "completed" },
    { target: "tsk-open", event: "status.changed", status: "canceled" },
    { target: "art-first", event: "record.created" },
    { target: "fnd-first", event: "record.created" },
    { target: "icon-global-sample", event: "record.updated", project: "" },
  ].map(event => ({ project: "pj-sample", ...event }));
  const result = await applyBoardEvents(async (method, params) => {
    if (method === "artifact.get") return artifact;
    if (method === "finding.get") return finding;
    if (method === "watch.list") return { items: [] };
    if (method === "timeline.list") {
      const id = params.before_cursor - 1;
      return { items: [{ id, from: { deleted: id === 5, record: { status: "completed" } } }] };
    }
    assert.deepEqual([method, params], ["task.get", { id: "tsk-open", summary: true }]);
    return { record: { id: params.id, status: "canceled" } };
  }, board, { cursor: 9, events });
  assert.equal(result.visibilityChanged, true);
  assert.equal(result.reloadIcons, true);
  assert.equal(result.findingsChanged, true);
  assert.deepEqual(result.board.tasks, []);
  assert.equal(result.board.completed, 0);
  assert.equal(result.board.canceled, 1);
  assert.deepEqual(result.board.artifacts, [artifact]);
  assert.deepEqual(result.board.findings, [finding]);
});
