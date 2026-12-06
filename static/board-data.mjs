export const methodMissing = error => error?.code === -32601 || /method not found/i.test(error?.message || "");
export const recordMissing = error => error?.code === -32004 || /record not found/i.test(error?.message || "");
export const terminalTask = task => ["completed", "canceled"].includes(task?.record?.status);
const recordId = wrapper => wrapper.record.id;

export function normalizeBoard(board) {
  return {
    ...board,
    tasks: board.tasks || [],
    artifacts: board.artifacts || [],
    findings: board.findings || [],
    knowledge: (board.knowledge || []).map(item => item.record ? item : { record: item }),
    timeline: board.timeline || [],
  };
}

async function projectFindings(call, project) {
  const items = [];
  let cursor;
  do {
    const page = await call("finding.list", { project, ...(cursor ? { cursor } : {}) });
    items.push(...page.items);
    cursor = page.has_more ? page.next_cursor : null;
  } while (cursor);
  return items;
}

export async function loadBoard(call, id, loadProjectRecords = true) {
  let board;
  try {
    board = await call("project.board", { id });
  } catch (error) {
    if (!methodMissing(error)) throw error;
    return { board: normalizeBoard(await call("project.snapshot", { id })), lightweight: false };
  }
  if (loadProjectRecords) {
    const [artifacts, findings] = await Promise.all([
      call("artifact.list", { parent: id }).then(page => page.items),
      board.findings ?? projectFindings(call, id),
    ]);
    board = { ...board, artifacts, findings };
  }
  return { board: normalizeBoard(board), lightweight: true };
}

export async function timelinePage(call, project, before) {
  return call("timeline.list", {
    project, paginated: true, limit: 50, ...(before == null ? {} : { before_cursor: before }),
  });
}

export async function completedPage(call, project, cursor) {
  return call("task.list", {
    project, status: ["completed", "canceled"], summary: true, limit: 30,
    ...(cursor == null ? {} : { cursor }),
  });
}

export async function ticketEntry(call, ticket, previous = []) {
  const { items } = await call("job.list", { parent: recordId(ticket), summary: true });
  const order = new Map((ticket.record.jobs || previous.map(job => job.record)).map((job, index) => [job.id, index]));
  const jobs = [...items].sort((left, right) => (
    (left.constraints?.order ?? order.get(recordId(left)) ?? Infinity) - (right.constraints?.order ?? order.get(recordId(right)) ?? Infinity)
  ));
  return { ticket, jobs };
}

export async function taskTickets(call, id) {
  const { items } = await call("ticket.list", { parent: id, summary: true });
  return Promise.all(items.map(ticket => ticketEntry(call, ticket)));
}

const targetKind = {
  pj: "project", prj: "project", tsk: "task", tkt: "ticket", job: "job", run: "run",
  knw: "knowledge", watch: "watch", icon: "icon", art: "artifact", fnd: "finding",
};

export async function applyBoardEvents(call, board, batch) {
  const project = recordId(board.project);
  const events = batch.events.filter(event => event.project == null || event.project === project
    || (event.project === "" && event.target?.startsWith("icon-")));
  const tasks = new Map(board.tasks.map(entry => [recordId(entry.task), { ...entry, tickets: [...entry.tickets] }]));
  const owners = new Map();
  for (const [id, entry] of tasks) {
    for (const item of entry.tickets) {
      owners.set(recordId(item.ticket), id);
      for (const job of item.jobs) owners.set(recordId(job), recordId(item.ticket));
    }
  }
  const watchIds = new Set(board.watches?.map(watch => watch.id));
  const knowledgeIds = new Set(board.knowledge.map(recordId));
  // Core accepts arbitrary declared Watch IDs and its event stream does not include record kinds.
  const ambiguous = events.some(event => !event.kind && event.project !== "" && event.target !== project
    && !watchIds.has(event.target) && !knowledgeIds.has(event.target)
    && !tasks.has(event.target) && !owners.has(event.target));
  const discoveredWatches = ambiguous ? (await call("watch.list", { project })).items : null;
  for (const watch of discoveredWatches || []) watchIds.add(watch.id);
  const taskEvents = new Map();
  const tickets = new Map();
  const knowledge = new Set();
  const artifacts = new Set();
  const findings = new Set();
  const affected = new Set();
  let reloadWatches = false;
  let reloadIcons = false;
  let reloadProject = false;
  let visibilityChanged = false;
  const get = async (kind, id, params) => {
    try {
      return await call(`${kind}.get`, { id, ...params });
    } catch (error) {
      if (!recordMissing(error)) throw error;
      return null;
    }
  };

  for (const event of events) {
    const id = event.target;
    const kind = event.kind || (watchIds.has(id) ? "watch" : null)
      || (knowledgeIds.has(id) ? "knowledge" : null)
      || targetKind[id?.split("-")[0]]
      || (event.event?.startsWith("knowledge.") || /^[a-f0-9]{32}$/i.test(id) ? "knowledge" : null);
    if (kind === "task") {
      if (!taskEvents.has(id)) taskEvents.set(id, []);
      taskEvents.get(id).push(event);
      if (event.event === "record.deleted" || event.event === "status.changed") reloadWatches = true;
    } else if (kind === "ticket") {
      tickets.set(id, event.event !== "record.deleted");
      if (event.event === "record.deleted") reloadWatches = true;
    } else if (kind === "job") {
      let ticket = owners.get(id) || event.ticket;
      if (!ticket && event.event !== "record.deleted") {
        try {
          ticket = (await call("ticket.brief", { id })).ticket.record.id;
        } catch (error) {
          if (!recordMissing(error)) throw error;
        }
      }
      if (ticket && tickets.get(ticket) !== false) tickets.set(ticket, true);
      reloadWatches = true;
    } else if (kind === "run" || kind === "watch") {
      reloadWatches = true;
      if (event.ticket) affected.add(event.ticket);
      if (kind === "run") affected.add(id);
    } else if (kind === "project") {
      reloadProject = id === project;
    } else if (kind === "knowledge") {
      knowledge.add(id);
    } else if (kind === "artifact") {
      artifacts.add(id);
    } else if (kind === "finding") {
      findings.add(id);
    } else if (kind === "icon") {
      reloadIcons = true;
    }
  }

  const counts = { completed: board.completed ?? 0, canceled: board.canceled ?? 0 };
  const summaries = await Promise.all([...taskEvents].map(async ([id, changes]) => {
    const last = changes.at(-1);
    const task = last.event === "record.deleted" ? null : await get("task", id, { summary: true });
    const prior = tasks.get(id)?.task.record.status;
    const first = changes[0];
    let previous;
    if (!prior && first.event === "record.deleted" && first.id != null) {
      // A physical purge can follow a soft deletion of the same terminal Task.
      const page = await call("timeline.list", {
        project, limit: 1, before_cursor: first.id + 1, include_deleted: true,
      });
      if (page.items[0]?.id === first.id) previous = page.items[0].from;
    }
    return { id, changes, task, status: previous?.deleted ? null : prior ?? previous?.record?.status };
  }));
  for (const { id, changes, task, status: initialStatus } of summaries) {
    const entry = tasks.get(id);
    let status = initialStatus;
    for (const change of changes) {
      const deleted = change.event === "record.deleted";
      if (status === undefined && (deleted || change.event === "record.updated")) status = change.status;
      const next = deleted ? null : change.status ?? task?.record.status;
      if (status !== next) {
        if (Object.hasOwn(counts, status)) counts[status]--;
        if (Object.hasOwn(counts, next)) counts[next]++;
        visibilityChanged ||= Object.hasOwn(counts, status) || Object.hasOwn(counts, next);
      } else if (deleted) {
        visibilityChanged = true;
      }
      status = next;
    }
    affected.add(id);
    if (!task || terminalTask(task)) {
      tasks.delete(id);
    } else {
      tasks.set(id, { task, tickets: entry?.tickets || [] });
    }
  }

  const changedTickets = await Promise.all([...tickets].map(async ([id, present]) => {
    const knownTask = owners.get(id);
    const ticket = present ? await get("ticket", id, { summary: true }) : null;
    const taskId = ticket?.record.task || knownTask;
    if (!taskId || !tasks.has(taskId)) return [id, taskId, null];
    const previous = tasks.get(taskId).tickets.find(item => recordId(item.ticket) === id);
    if (ticket && previous?.ticket.revision === ticket.revision
        && Object.hasOwn(previous.ticket.record, "depends") && !Object.hasOwn(ticket.record, "depends")) {
      ticket.record.depends = previous.ticket.record.depends;
    }
    return [id, taskId, ticket ? await ticketEntry(call, ticket, previous?.jobs) : null];
  }));
  const aggregateTasks = new Set();
  for (const [id, taskId, replacement] of changedTickets) {
    affected.add(id);
    const entry = tasks.get(taskId);
    if (!entry) continue;
    aggregateTasks.add(taskId);
    affected.add(taskId);
    const index = entry.tickets.findIndex(item => recordId(item.ticket) === id);
    if (index < 0 && replacement) entry.tickets.push(replacement);
    else if (index >= 0) entry.tickets.splice(index, 1, ...(replacement ? [replacement] : []));
  }
  await Promise.all([...aggregateTasks].filter(id => !taskEvents.has(id)).map(async id => {
    const summary = await get("task", id, { summary: true });
    if (summary) tasks.get(id).task = summary;
  }));

  const mergeRecords = async (kind, rows, ids) => {
    if (!ids.size) return rows ?? [];
    const items = new Map((rows ?? []).map(item => [(item.record ?? item).id, item]));
    const changes = await Promise.all([...ids].map(async id => [id, await get(kind, id)]));
    for (const [id, item] of changes) {
      if (item) items.set(id, item);
      else items.delete(id);
    }
    return [...items.values()];
  };
  const [projectRow, watches, updatedKnowledge, artifactRows, findingRows] = await Promise.all([
    reloadProject ? get("project", project, { summary: true }) : board.project,
    discoveredWatches ?? (reloadWatches ? call("watch.list", { project }).then(result => result.items) : board.watches),
    Promise.all([...knowledge].map(async id => [id, await get("knowledge", id, { summary: true })])),
    mergeRecords("artifact", board.artifacts, artifacts),
    mergeRecords("finding", board.findings, findings),
  ]);
  const knowledgeRows = new Map(board.knowledge.map(item => [recordId(item), item]));
  for (const [id, item] of updatedKnowledge) {
    if (item?.record.status === "active") knowledgeRows.set(id, item);
    else knowledgeRows.delete(id);
  }
  return {
    board: {
      ...board, project: projectRow || board.project, tasks: [...tasks.values()], watches,
      knowledge: [...knowledgeRows.values()], artifacts: artifactRows, findings: findingRows,
      completed: Math.max(0, counts.completed), canceled: Math.max(0, counts.canceled),
      cursor: batch.cursor,
    },
    events, affected, reloadIcons, visibilityChanged, knowledge, findingsChanged: findings.size > 0,
    projectDeleted: reloadProject && !projectRow,
  };
}
