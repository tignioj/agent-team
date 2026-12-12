export interface ToolParameter {
  name: string;
  label?: string;
  type: 'text' | 'number' | 'choice' | 'boolean';
  optional?: boolean;
  choices?: string[];
  min?: number;
  max?: number;
  limit?: number;
}

export function validSchema(params: unknown): params is ToolParameter[] {
  if (!Array.isArray(params) || params.length > 12 || new Set(params.map(p => p?.name)).size !== params.length) return false;
  return params.every(p => p && typeof p.name === 'string' && /^[A-Za-z][a-zA-Z0-9_]{0,39}$/.test(p.name)
    && !['constructor', 'prototype'].includes(p.name)
    && Object.keys(p).every(k => ['name','label','type','optional'].includes(k) ||
      (p.type === 'choice' && k === 'choices') || (p.type === 'text' && k === 'limit') ||
      (p.type === 'number' && ['min','max'].includes(k)))
    && (p.label === undefined || (typeof p.label === 'string' && p.label.length <= 80))
    && (p.optional === undefined || typeof p.optional === 'boolean')
    && ['text', 'number', 'choice', 'boolean'].includes(p.type)
    && (p.limit === undefined || (Number.isSafeInteger(p.limit) && p.limit > 0 && p.limit <= 1000))
    && (p.type !== 'number' || (Number.isFinite(p.min) && Number.isFinite(p.max) && p.min <= p.max))
    && (p.type !== 'choice' || (Array.isArray(p.choices) && p.choices.length > 0 && p.choices.length <= 50 &&
      new Set(p.choices).size === p.choices.length &&
      p.choices.every((value: unknown) => typeof value === 'string' && value.trim() && value.length <= 160 &&
        value.isWellFormed() && !/[\u0000-\u001f\u007f]/.test(value)))));
}

export function toolArguments(schema: ToolParameter[], input: unknown) {
  if (!input || typeof input !== 'object' || Array.isArray(input) ||
    Object.keys(input).some(k => !schema.some(p => p.name === k))) throw new Error('工具参数不符合定义');
  const result: Record<string, string | number | boolean> = {};
  for (const p of schema) {
    const value = Object.hasOwn(input, p.name) ? (input as Record<string, unknown>)[p.name] : undefined;
    if (p.optional && (value === undefined || value === '')) continue;
    if (p.type === 'boolean' && typeof value === 'boolean') result[p.name] = value;
    else if (p.type === 'number' && typeof value === 'number' && Number.isFinite(value) &&
      value >= p.min! && value <= p.max!) result[p.name] = value;
    else if (p.type === 'choice' && typeof value === 'string' && p.choices?.includes(value)) result[p.name] = value;
    else if (p.type === 'text' && typeof value === 'string' && value.trim() && value.length <= (p.limit ?? 200)
      && value.isWellFormed() && !/[\u0000-\u001f\u007f]/.test(value)) result[p.name] = value.trim();
    else throw new Error('请核对工具参数「' + (p.label ?? p.name) + '」');
  }
  return result;
}
