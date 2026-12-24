import { createHash } from "node:crypto";

export const METADATA_SECTION = "Memory Metadata";

export function revisionOf(content) {
  return createHash("sha256").update(content).digest("hex");
}

// Section boundaries ignore fenced code so examples cannot become update targets.
export function sectionsOf(content) {
  const sections = [];
  let fence = null;
  let offset = 0;
  for (const line of content.match(/[^\n]*(?:\n|$)/g) || []) {
    if (!line) continue;
    const text = line.replace(/\r?\n$/, "");
    const marker = text.match(/^ {0,3}(`{3,}|~{3,})/);
    if (marker) {
      if (!fence) fence = marker[1];
      else if (marker[1][0] === fence[0] && marker[1].length >= fence.length && text.slice(marker[0].length).trim() === "") fence = null;
    } else if (!fence) {
      const heading = text.match(/^##[ \t]+(.+?)[ \t]*$/) || (text.trim() === "Relations:" ? [text, "Relations"] : null);
      if (heading) {
        if (sections.length) sections[sections.length - 1].end = offset;
        sections.push({ name: heading[1].replace(/[ \t]+#+$/, "").trim(), start: offset, bodyStart: offset + line.length, end: content.length });
      }
    }
    offset += line.length;
  }
  return sections;
}

export function updateSections(content, updates) {
  let result = content;
  const newline = content.includes("\r\n") ? "\r\n" : "\n";
  for (const [name, body] of Object.entries(updates)) {
    if (!name.trim() || /[\r\n]/.test(name) || typeof body !== "string") throw new Error("章节名称须为单行，章节内容须为字符串");
    const matches = sectionsOf(result).filter(section => section.name === name);
    if (matches.length > 1) throw new Error(`章节名称不唯一: ${name}`);
    const nextBody = body.replace(/\r?\n/g, newline).replace(/\s+$/, "") + newline + newline;
    if (matches.length) {
      const section = matches[0];
      const separator = result.slice(section.start, section.bodyStart).endsWith("\n") ? "" : newline;
      result = result.slice(0, section.bodyStart) + separator + nextBody + result.slice(section.end);
    } else {
      result += (result.endsWith(newline + newline) ? "" : newline + newline) + `## ${name}${newline}` + nextBody;
    }
  }
  return result;
}

export function validateMetadata(metadata) {
  if (!metadata || typeof metadata !== "object" || Array.isArray(metadata)) throw new Error("metadata须为对象");
  for (const field of ["summary", "projectRoot", "reviewedAt"]) {
    if (metadata[field] !== undefined && typeof metadata[field] !== "string") throw new Error(`metadata.${field}须为字符串`);
  }
  for (const field of ["aliases", "files"]) {
    if (metadata[field] !== undefined && (!Array.isArray(metadata[field]) || metadata[field].length > 100 || metadata[field].some(value => typeof value !== "string" || !value.trim() || /[\r\n]/.test(value)))) throw new Error(`metadata.${field}须为最多100项的非空单行字符串数组`);
  }
  if (metadata.role !== undefined && !["overview", "feature", "rule", "decision", "note"].includes(metadata.role)) throw new Error("metadata.role不受支持");
  if (metadata.reviewedAt && !/^\d{4}-\d{2}-\d{2}(?:T.*)?$/.test(metadata.reviewedAt)) throw new Error("reviewedAt使用ISO日期或时间");
  if (metadata.sourceHashes !== undefined && (!metadata.sourceHashes || typeof metadata.sourceHashes !== "object" || Array.isArray(metadata.sourceHashes) || Object.values(metadata.sourceHashes).some(value => !/^[a-f0-9]{64}$/.test(value)))) throw new Error("sourceHashes须为文件路径到SHA-256的映射");
  return metadata;
}

export function parseMetadata(content, headings = sectionsOf(content)) {
  const sections = headings.filter(section => section.name === METADATA_SECTION);
  if (!sections.length) return { metadata: {}, warnings: [] };
  try {
    if (sections.length !== 1) throw new Error("元数据章节重复");
    const section = sections[0];
    let body = content.slice(section.bodyStart, section.end).trim();
    body = body.replace(/^```json\s*\r?\n([\s\S]*?)\r?\n```\s*$/, "$1");
    return { metadata: validateMetadata(JSON.parse(body)), warnings: [] };
  } catch (error) {
    return { metadata: {}, warnings: [`元数据未解析: ${error.message}`] };
  }
}

export function writeMetadata(content, metadata) {
  validateMetadata(metadata);
  return updateSections(content, { [METADATA_SECTION]: "```json\n" + JSON.stringify(metadata, null, 2) + "\n```" });
}

export function withoutMachineSections(content, headings = sectionsOf(content)) {
  const sections = headings.filter(section => [METADATA_SECTION, "Relations"].includes(section.name));
  let result = content;
  for (const section of sections.reverse()) result = result.slice(0, section.start) + result.slice(section.end);
  return result;
}

export function parseRelations(content, headings = sectionsOf(content)) {
  return headings.filter(section => section.name === "Relations")
    .flatMap(section => content.slice(section.bodyStart, section.end).split(/\r?\n/))
    .map(line => line.match(/^\s*-\s+(\w+):\s+(.+?)\s*$/))
    .filter(Boolean)
    .map(match => ({ type: match[1], target: match[2].replace(/^\[\[(.*)\]\]$/, "$1") }));
}
