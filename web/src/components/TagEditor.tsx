import { useState } from 'react';
import { Plus, X } from 'lucide-react';

/** Suggested tags for room entries and equipment. Free text and "key: value" tags work too. */
export const TAG_SUGGESTIONS: { group: string; tags: string[] }[] = [
  { group: 'Room features', tags: ['projector', 'TV screen', 'whiteboard', 'video call', 'speakerphone', 'air conditioning', 'capacity: 4', 'capacity: 8', 'capacity: 12'] },
  { group: 'Equipment', tags: ['printer', 'scanner', 'coffee machine', 'water dispenser', 'fridge', 'server rack', 'Wi-Fi access point', 'charging point', 'lockers'] },
  { group: 'Safety', tags: ['first aid kit', 'fire extinguisher', 'AED', 'emergency exit', 'assembly point'] },
  { group: 'Access', tags: ['wheelchair accessible', 'badge required', 'restricted', 'visitors welcome', 'quiet zone'] },
];

/** Normalise a tag the way the server does (trim, single spaces, "key: value" spacing). */
export function cleanTag(t: string): string {
  return t.replace(/\s+/g, ' ').replace(/\s*:\s*/, ': ').trim().slice(0, 60);
}

/** Case-insensitive match of a search query against a POI's name, category and tags. */
export function matchesQuery(poi: { name: string; category: string; tags?: string[] }, q: string): boolean {
  const needle = q.trim().toLowerCase();
  if (!needle) return true;
  return [poi.name, poi.category, ...(poi.tags ?? [])].some((s) => s.toLowerCase().includes(needle));
}

export function TagEditor({ value, onChange }: { value: string[]; onChange: (tags: string[]) => void }) {
  const [text, setText] = useState('');
  const [open, setOpen] = useState(false);
  const has = (t: string) => value.some((v) => v.toLowerCase() === t.toLowerCase());
  const add = (raw: string) => {
    const t = cleanTag(raw);
    if (t && !has(t) && value.length < 30) onChange([...value, t]);
    setText('');
  };
  const remove = (t: string) => onChange(value.filter((v) => v !== t));

  return (
    <div className="tag-editor">
      <div className="tag-box" onClick={(e) => (e.currentTarget.querySelector('input') as HTMLInputElement | null)?.focus()}>
        {value.map((t) => (
          <span key={t} className={`tag-chip ${t.includes(':') ? 'kv' : ''}`}>
            {t}
            <button type="button" aria-label={`Remove ${t}`} onClick={() => remove(t)}><X size={12} /></button>
          </span>
        ))}
        <input
          value={text}
          onChange={(e) => setText(e.target.value)}
          onFocus={() => setOpen(true)}
          onKeyDown={(e) => {
            if ((e.key === 'Enter' || e.key === ',') && text.trim()) {
              e.preventDefault();
              add(text);
            } else if (e.key === 'Backspace' && !text && value.length) {
              remove(value[value.length - 1]);
            }
          }}
          placeholder={value.length ? 'Add tag…' : 'e.g. projector, capacity: 8, asset: PRN-204'}
          aria-label="Add tag"
        />
      </div>
      <button type="button" className="ghost tag-toggle" onClick={() => setOpen(!open)}>
        <Plus size={14} /> {open ? 'Hide suggestions' : 'Suggestions'}
      </button>
      {open && (
        <div className="tag-suggest">
          {TAG_SUGGESTIONS.map((g) => (
            <div key={g.group} className="tag-group">
              <small>{g.group}</small>
              <div>
                {g.tags.filter((t) => !has(t)).map((t) => (
                  <button key={t} type="button" className="tag-sugg" onClick={() => add(t)}>+ {t}</button>
                ))}
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

/** Read-only chips (lists, AR cards). */
export function TagChips({ tags, max = 4 }: { tags: string[]; max?: number }) {
  if (!tags.length) return null;
  const more = tags.length - max;
  return (
    <span className="tag-chips">
      {tags.slice(0, max).map((t) => <span key={t} className={`tag-chip small ${t.includes(':') ? 'kv' : ''}`}>{t}</span>)}
      {more > 0 && <span className="tag-chip small more">+{more}</span>}
    </span>
  );
}
