export type SkillFormat = 'extract' | 'table' | 'checklist';
export interface Binding {
  id: string;
  revision: number;
  params?: Record<string, string>;
}
export interface SkillConfig { skill?: Binding | null; skills?: Binding[] }
export const bindings = (config: SkillConfig) => config.skills ?? (config.skill ? [config.skill] : []);

const placeholder = /\{\{\s*([\p{Script=Han}A-Za-z][\p{Script=Han}A-Za-z0-9_]{0,31})\s*\}\}/gu;
export function parameters(text: string): string[] {
  return [...new Set([...text.matchAll(placeholder)].map(match => match[1]))];
}

// Plain, single-pass interpolation only. Values are never expressions or code.
export function renderSkill(text: string, values: unknown = {}): string {
  const keys = parameters(text);
  if (keys.length > 8) throw new Error('一个技能最多支持 8 个参数');
  if (!values || typeof values !== 'object' || Array.isArray(values) ||
      Object.keys(values).some(key => !keys.includes(key))) throw new Error('技能参数与所选版本不符');
  const record = values as Record<string, unknown>;
  const result = text.replace(placeholder, (_, key: string) => {
    const value = record[key];
    if (!Object.hasOwn(record, key) || typeof value !== 'string' || !value.trim() ||
        value.length > 160 || /[\u0000-\u001f]/.test(value)) throw new Error('技能参数须为 1 至 160 字的单行文本');
    return value.trim();
  });
  if (result.length > 8000) throw new Error('替换参数后的技能指令不能超过 8000 字');
  return result;
}

export function renderExtract(format: SkillFormat, rows: { title: string; excerpt: string }[]) {
  const cell = (text: string) => text.replaceAll('\\', '\\\\').replaceAll('|', '\\|').replace(/[\r\n]+/g, ' ');
  const lines = rows.map(({ title, excerpt }, i) => {
    const label = '[' + (i + 1) + '] ' + title;
    if (format === 'table') return '| ' + cell(label) + ' | ' + cell(excerpt) + ' |';
    if (format === 'checklist') return '- [ ] ' + label + ' — ' + excerpt.replace(/[\r\n]+/g, ' ');
    return '## ' + label + '\n\n' + excerpt;
  });
  return format === 'table' ? ['| 来源 | 摘录 |', '| --- | --- |', ...lines].join('\n') : lines.join('\n\n');
}
