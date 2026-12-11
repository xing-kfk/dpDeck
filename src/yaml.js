/**
 * 极简 YAML 子集解析器（零依赖）。
 * 支持：缩进映射 / 列表 / `- key: value` 列表项 / 引号字符串 / 数字 / 布尔 / null /
 *       内联 [a, b] 与 {a: 1} / 行注释 # / 多行 `|` `>` 块。
 * 不支持：锚点、别名、复杂流式语法、多文档。配置文件请保持在这个子集内。
 */

const TRUE = new Set(['true', 'yes', 'on']);
const FALSE = new Set(['false', 'no', 'off']);

function stripComment(line) {
  let inS = false;
  let inD = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (c === "'" && !inD) inS = !inS;
    else if (c === '"' && !inS) inD = !inD;
    else if (c === '#' && !inS && !inD && (i === 0 || /\s/.test(line[i - 1]))) {
      return line.slice(0, i);
    }
  }
  return line;
}

function unquote(s) {
  const t = s.trim();
  if ((t.startsWith('"') && t.endsWith('"')) || (t.startsWith("'") && t.endsWith("'"))) {
    const body = t.slice(1, -1);
    return t[0] === '"' ? body.replace(/\\n/g, '\n').replace(/\\t/g, '\t').replace(/\\"/g, '"') : body.replace(/''/g, "'");
  }
  return t;
}

/** 找到 key 与 value 之间的冒号位置（排除引号内、排除 http:// 这种） */
function findColon(text) {
  let inS = false;
  let inD = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === "'" && !inD) inS = !inS;
    else if (c === '"' && !inS) inD = !inD;
    else if (c === ':' && !inS && !inD) {
      const next = text[i + 1];
      if (next === undefined || next === ' ' || next === '\t') return i;
    }
  }
  return -1;
}

function splitInline(body) {
  const parts = [];
  let cur = '';
  let depth = 0;
  let inS = false;
  let inD = false;
  for (const c of body) {
    if (c === "'" && !inD) inS = !inS;
    else if (c === '"' && !inS) inD = !inD;
    if (!inS && !inD) {
      if (c === '[' || c === '{' || c === '(') depth++;
      if (c === ']' || c === '}' || c === ')') depth--;
      if (c === ',' && depth === 0) {
        parts.push(cur);
        cur = '';
        continue;
      }
    }
    cur += c;
  }
  if (cur.trim()) parts.push(cur);
  return parts;
}

function parseScalar(raw) {
  const t = raw.trim();
  if (t === '') return null;
  if ((t.startsWith('"') && t.endsWith('"')) || (t.startsWith("'") && t.endsWith("'"))) return unquote(t);
  if (t === 'null' || t === '~') return null;
  const low = t.toLowerCase();
  if (TRUE.has(low)) return true;
  if (FALSE.has(low)) return false;
  if (t.startsWith('[') && t.endsWith(']')) {
    const body = t.slice(1, -1).trim();
    if (!body) return [];
    return splitInline(body).map((p) => parseScalar(p));
  }
  if (t.startsWith('{') && t.endsWith('}')) {
    const body = t.slice(1, -1).trim();
    const obj = {};
    if (!body) return obj;
    for (const p of splitInline(body)) {
      const ci = findColon(p);
      if (ci < 0) obj[unquote(p)] = null;
      else obj[unquote(p.slice(0, ci))] = parseScalar(p.slice(ci + 1));
    }
    return obj;
  }
  if (/^-?\d+$/.test(t)) return Number.parseInt(t, 10);
  if (/^-?\d*\.\d+$/.test(t)) return Number.parseFloat(t);
  return t;
}

export function parseYaml(text) {
  const lines = [];
  const rawLines = String(text ?? '').split(/\r?\n/);

  // 先收集行，处理 YAML 块标量 `|` 与 `>`
  for (let i = 0; i < rawLines.length; i++) {
    const raw = rawLines[i];
    const noComment = stripComment(raw);
    if (!noComment.trim()) continue;
    if (noComment.trim() === '---' || noComment.trim() === '...') continue;
    const indent = noComment.length - noComment.trimStart().length;
    let t = noComment.trim();
    // 块标量：把后续更深的行收进来
    const m = /^(.*?):\s*([|>])[+-]?$/.exec(t);
    if (m) {
      const blockIndent = indent;
      const collected = [];
      let j = i + 1;
      for (; j < rawLines.length; j++) {
        const l = rawLines[j];
        if (!l.trim()) {
          collected.push('');
          continue;
        }
        const ind = l.length - l.trimStart().length;
        if (ind <= blockIndent) break;
        collected.push(l.slice(Math.min(ind, blockIndent + 2)));
      }
      i = j - 1;
      const joined = m[2] === '|' ? collected.join('\n') : collected.join(' ').replace(/\s+/g, ' ');
      lines.push({ indent, key: unquote(m[1]), block: joined.trimEnd() });
      continue;
    }
    lines.push({ indent, text: t });
  }

  let pos = 0;

  const isListLine = (ln) => ln && ln.text !== undefined && (ln.text === '-' || ln.text.startsWith('- '));

  function parseBlock(indent) {
    const ln = lines[pos];
    if (!ln) return null;
    if (isListLine(ln)) return parseList(indent);
    return parseMap(indent);
  }

  function parseMap(indent) {
    const obj = {};
    while (pos < lines.length) {
      const ln = lines[pos];
      if (ln.block !== undefined) {
        if (ln.indent !== indent) break;
        obj[ln.key] = ln.block;
        pos++;
        continue;
      }
      if (ln.indent < indent) break;
      if (ln.indent > indent) {
        pos++;
        continue;
      }
      if (isListLine(ln)) break;
      const ci = findColon(ln.text);
      if (ci < 0) {
        pos++;
        continue;
      }
      const key = unquote(ln.text.slice(0, ci));
      const rest = ln.text.slice(ci + 1).trim();
      pos++;
      if (rest !== '') {
        obj[key] = parseScalar(rest);
        continue;
      }
      const next = lines[pos];
      if (next && (next.block !== undefined ? next.indent > indent : next.indent > indent)) {
        obj[key] = next.block !== undefined ? next.block : parseBlock(next.indent);
        if (next.block !== undefined) pos++;
      } else if (next && next.indent === indent && isListLine(next)) {
        obj[key] = parseList(indent);
      } else if (next && next.block !== undefined && next.indent === indent) {
        obj[key] = next.block;
        pos++;
      } else {
        obj[key] = null;
      }
    }
    return obj;
  }

  function parseList(indent) {
    const arr = [];
    while (pos < lines.length) {
      const ln = lines[pos];
      if (ln.block !== undefined || ln.indent !== indent || !isListLine(ln)) break;
      const content = ln.text === '-' ? '' : ln.text.slice(2).trim();
      if (content === '') {
        pos++;
        const next = lines[pos];
        if (next && next.indent > indent) {
          arr.push(next.block !== undefined ? next.block : parseBlock(next.indent));
          if (next.block !== undefined) pos++;
        } else arr.push(null);
        continue;
      }
      const ci = findColon(content);
      const looksLikeMap = ci > 0 && !/^["'].*["']$/.test(content) && !content.startsWith('[') && !content.startsWith('{');
      if (looksLikeMap) {
        // 把 "- k: v" 改写成缩进 2 的 "k: v"，交给 parseMap 处理整段（含后续更深行）
        lines[pos] = { indent: indent + 2, text: content };
        arr.push(parseMap(indent + 2));
      } else {
        arr.push(parseScalar(content));
        pos++;
      }
    }
    return arr;
  }

  const result = parseBlock(lines[0] ? lines[0].indent : 0);
  return result ?? {};
}

/** 自动识别 JSON / YAML 文本 */
export function parseConfigText(text) {
  const t = String(text ?? '').trim();
  if (t.startsWith('{')) {
    try {
      return JSON.parse(t);
    } catch (e) {
      throw new Error(`JSON 解析失败: ${e.message}`);
    }
  }
  return parseYaml(t);
}
