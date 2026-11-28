// A cheap outline of a script source (classes, instances, procedures, methods) for an editor's
// navigation list.

import { parseScript } from '../syntax/index.js';

/**
 * @param {string} text  script source
 * @param {{ language?: 'auto'|'sci'|'studio', filename?: string }} [options]
 * @returns {{ kind: 'class'|'instance'|'procedure'|'method', name: string, parent?: string, line: number,
 *   endLine: number, offset: number }[]} in source order. Works on sources with syntax errors too:
 *   whatever could be parsed is listed.
 */
export function getScriptOutline(text, options = {}) {
  const { script } = parseScript(text, { filename: options.filename, language: options.language || 'auto', isHeader: false });
  const out = [];
  const add = (kind, node, parent) => {
    const entry = { kind, name: node.name, line: node.pos.line, endLine: node.end ? node.end.line : node.pos.line, offset: node.pos.offset };
    if (parent) entry.parent = parent;
    out.push(entry);
  };
  const visit = (items) => {
    for (const item of items) {
      if (item.type === 'ProcedureDefinition') {
        add('procedure', item, item.class || undefined);
      } else if (item.type === 'ClassDefinition') {
        add(item.isInstance ? 'instance' : 'class', item);
        for (const proc of item.procedures || []) add('procedure', proc, item.name);
        for (const method of item.methods) add('method', method, item.name);
      } else if (item.type === 'IfDef') {
        visit(item.items);
      }
    }
  };
  visit(script.items);
  return out.sort((a, b) => a.offset - b.offset);
}
