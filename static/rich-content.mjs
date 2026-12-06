const escapeHtml = value => String(value).replace(/[&<>"']/g, char => ({
  "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
})[char]);

export function httpUrl(value) {
  if (typeof value !== "string" || !/^https?:\/\//i.test(value) || /[\s\\\u0000-\u001f]/.test(value)) return "";
  try {
    return new URL(value).hostname ? value : "";
  } catch {
    return "";
  }
}

export function normalizeArtifacts(ids, records) {
  if (!ids?.length || !records?.length) return [];
  const catalog = new Map(records.map(item => {
    const record = item.record ?? item;
    return [record.id, record];
  }));
  return [...new Set(ids)].flatMap(id => {
    const artifact = catalog.get(id);
    const uri = artifact?.uri?.trim();
    if (!uri) return [];
    const url = httpUrl(uri);
    const local = /^file:/i.test(uri) || /^[a-z]:[\\/]/i.test(uri) || !/^[a-z][\w+.-]*:/i.test(uri);
    return [{ ...artifact, uri, label: artifact.title || id, url, local }];
  });
}

function externalLink(url, label) {
  return `<a href="${escapeHtml(url)}" target="_blank" rel="noopener noreferrer">${label}</a>`;
}

function referenceLink(item, index, label) {
  if (item.url) return externalLink(item.url, label);
  if (!item.local) return label;
  return `<button type="button" class="markdown-artifact" data-artifact="${index}">${label}</button>`;
}

function artifactAliases(artifacts) {
  const aliases = new Map();
  const add = (alias, index) => {
    if (alias && !aliases.has(alias)) aliases.set(alias, index);
  };
  artifacts.forEach(({ id, uri, label, local }, index) => {
    if (!local && !httpUrl(uri)) return;
    add(id, index);
    add(uri, index);
    add(label, index);
    if (/^file:/i.test(uri)) {
      try {
        const path = decodeURIComponent(new URL(uri).pathname);
        const native = path.replace(/^\/(?=[a-z]:\/)/i, "");
        add(native, index);
        if (/^[a-z]:\//i.test(native)) add(native.replaceAll("/", "\\"), index);
      } catch {
        // The original URI can still be referenced.
      }
    }
  });
  return aliases;
}

export function renderMarkdown(value, artifacts = []) {
  const aliases = artifactAliases(artifacts);
  const references = [...aliases.keys()].sort((a, b) => b.length - a.length);
  const escapedReferences = references.map(ref => ref.replace(/[.*+?^$\{\}()|[\]\\]/g, "\\$&"));
  const refPattern = references.length ? `|(?<reference>${escapedReferences.join("|")})(?![\\p{L}\\p{N}_])` : "";
  const tokens = new RegExp(
    /(?<code>`+)(?<literal>[^`\n]+?)\k<code>(?!`)|\[(?<label>[^\]\n]+)\]\((?<href>(?:[^\s()<>]|\([^()\n]*\))+)\)|(?<url>https?:\/\/[^\s<>"'`]+)|(?<strong>\*\*|__)(?<bold>.+?)\k<strong>|(?<em>\*|_)(?<italic>[^*_\n]+)\k<em>/.source
    + refPattern, "giu",
  );
  const inline = (text, depth = 0) => {
    if (depth > 4) return escapeHtml(text);
    let html = "";
    let offset = 0;
    for (const match of text.matchAll(tokens)) {
      html += escapeHtml(text.slice(offset, match.index));
      const { code, literal, label, href, url, strong, bold, italic, reference } = match.groups;
      if (code) {
        const index = aliases.get(literal);
        const markup = `<code>${escapeHtml(literal)}</code>`;
        html += index === undefined ? markup : referenceLink(artifacts[index], index, markup);
      } else if (label) {
        const index = aliases.get(href);
        html += index !== undefined ? referenceLink(artifacts[index], index, escapeHtml(label))
          : httpUrl(href) ? externalLink(href, escapeHtml(label)) : escapeHtml(match[0]);
      } else if (url) {
        let link = url.replace(/[.,!?;:、。！？）】」』]+$/, "");
        while (link.endsWith(")") && link.split(")").length > link.split("(").length) {
          link = link.slice(0, -1);
        }
        html += (httpUrl(link) ? externalLink(link, escapeHtml(link)) : escapeHtml(link))
          + escapeHtml(url.slice(link.length));
      } else if (strong) {
        html += `<strong>${inline(bold, depth + 1)}</strong>`;
      } else if (italic) {
        html += `<em>${inline(italic, depth + 1)}</em>`;
      } else {
        const index = aliases.get(reference);
        const hasWordBefore = /[\p{L}\p{N}_]/u.test(text.slice(0, match.index).at(-1) || "");
        html += index === undefined || hasWordBefore ? escapeHtml(reference)
          : referenceLink(artifacts[index], index, escapeHtml(reference));
      }
      offset = match.index + match[0].length;
    }
    return html + escapeHtml(text.slice(offset));
  };

  const lines = String(value ?? "").split(/\r\n?|\n/);
  const list = /^\s*(?:([-*+])|(\d+)[.)])\s+(.+)$/;
  const heading = /^(#{1,4})\s+(.+)$/;
  const quote = /^\s*>\s?(.*)$/;
  const fence = /^\s*(`{3,}|~{3,})\s*([\w+-]*)\s*$/;
  const html = [];
  let index = 0;
  while (index < lines.length) {
    const line = lines[index++];
    const opening = line.match(fence);
    const title = line.match(heading);
    const firstItem = line.match(list);
    if (!line.trim()) continue;
    if (opening) {
      const codeLines = [];
      const closing = new RegExp(`^\\s*${opening[1][0]}{${opening[1].length},}\\s*$`);
      while (index < lines.length && !closing.test(lines[index])) codeLines.push(lines[index++]);
      index++;
      html.push(`<pre><code>${escapeHtml(codeLines.join("\n"))}</code></pre>`);
    } else if (title) {
      html.push(`<h${title[1].length}>${inline(title[2])}</h${title[1].length}>`);
    } else if (firstItem) {
      const tag = firstItem[2] ? "ol" : "ul";
      const start = firstItem[2] && firstItem[2] !== "1" ? ` start="${firstItem[2]}"` : "";
      const items = [firstItem[3]];
      while (index < lines.length) {
        const next = lines[index].match(list);
        if (!next || Boolean(next[2]) !== Boolean(firstItem[2])) break;
        items.push(next[3]);
        index++;
      }
      html.push(`<${tag}${start}>${items.map(item => `<li>${inline(item)}</li>`).join("")}</${tag}>`);
    } else if (quote.test(line)) {
      const quoted = [line.match(quote)[1]];
      while (index < lines.length && quote.test(lines[index])) quoted.push(lines[index++].match(quote)[1]);
      html.push(`<blockquote>${quoted.map(inlineLine => inline(inlineLine)).join("<br>")}</blockquote>`);
    } else {
      const paragraph = [line];
      while (lines[index]?.trim() && ![heading, quote, list, fence].some(pattern => pattern.test(lines[index]))) {
        paragraph.push(lines[index++]);
      }
      html.push(`<p>${paragraph.map(text => inline(text)).join("<br>")}</p>`);
    }
  }
  return html.join("");
}

const GITHUB_KINDS = { github_pr: "PR", github_ci: "CI", github_issue: "Issue" };

export function watchDisplay(watch) {
  const github = GITHUB_KINDS[watch.kind];
  const parts = String(watch.url || watch.target || "").match(
    /^(?:https?:\/\/github\.com\/)?([\w.-]+\/[\w.-]+)(?:#|\/(?:pull|issues|actions\/runs)\/)(\d+)/i,
  ) || String(watch.target || "").match(/^([\w.-]+\/[\w.-]+)#(\d+)/);
  const subject = parts ? `${parts[1]} #${parts[2]}` : watch.target || watch.url || watch.id;
  const url = httpUrl(watch.url) || httpUrl(watch.target)
    || (parts && github
      ? `https://github.com/${parts[1]}/${github === "CI" ? "actions"
        : `${github === "Issue" ? "issues" : "pull"}/${parts[2]}`}` : "");
  return {
    github, url, subject,
    kind: github ? `GitHub ${github}` : ({ shell: "Shell", file: "ファイル" })[watch.kind] || watch.kind,
    badge: `Watching ${github ? `${github}${parts ? ` #${parts[2]}` : ""}` : watch.kind}`,
    ticket: watch.ticket || "",
    job: watch.job || "",
  };
}

export function renderWatchRows(watches, labels) {
  return [...watches].sort((a, b) => Number(b.kind.startsWith("github_")) - Number(a.kind.startsWith("github_")))
    .map(watch => {
      const display = watchDisplay(watch);
      const info = labels(watch);
      const subject = escapeHtml(display.subject);
      const label = display.url ? externalLink(display.url, subject) : `<span>${subject}</span>`;
      const title = watch.title && watch.title !== display.subject ? `<span>${escapeHtml(watch.title)}</span>` : "";
      const match = watch.match ?? watch.condition;
      const condition = match == null ? "" : `<div class="watch-condition">${escapeHtml(
        typeof match === "string" ? match : JSON.stringify(match),
      )}</div>`;
      const jump = (kind, id, name) => id
        ? `<button type="button" class="btn secondary sm" data-watch-jump="${kind}" data-watch-id="${escapeHtml(watch.id)}">${kind} ${escapeHtml(name || id)}</button>`
        : "";
      const actions = jump("Ticket", info.ticketId, info.ticketTitle) + jump("Job", display.job, info.jobTitle);
      return `<section class="watch-row${display.github ? " watch-github" : ""}">
        <div class="watch-title"><strong>${escapeHtml(display.kind)}</strong>${label}${title}</div>
        <div class="watch-meta">${escapeHtml(watch.status)} · ${escapeHtml(watch.source || "declared")}</div>
        ${condition}${actions ? `<div class="modal-actions">${actions}</div>` : ""}
      </section>`;
    }).join("");
}
