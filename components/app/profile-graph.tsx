'use client';

import { useEffect, useState, useCallback } from 'react';
import { toast } from 'sonner';
import { Trash2 } from 'lucide-react';
import { Card, CardContent, CardHeader, CardTitle, CardDescription } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Textarea } from '@/components/ui/textarea';
import { Label } from '@/components/ui/label';
import { Skeleton } from '@/components/ui/skeleton';

type Node = { id: string; kind: string; key: string | null; value: { text?: string }; source: string | null };

const KINDS = ['experience', 'fact', 'preference', 'constraint', 'answer'] as const;
const KIND_LABEL: Record<string, string> = {
  experience: 'Experience', fact: 'Facts', preference: 'Preferences', constraint: 'Constraints', answer: 'Saved answers',
};

/**
 * Editor for the structured profile graph (the facts/experiences/answers the
 * agent and the auto-apply worker draw from). No API key needed — this is the
 * input layer you fill before running the agent.
 */
export function ProfileGraph() {
  const [nodes, setNodes] = useState<Node[]>([]);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [kind, setKind] = useState<string>('experience');
  const [text, setText] = useState('');
  const [importBox, setImportBox] = useState('');

  const load = useCallback(async () => {
    try {
      const res = await fetch('/api/profile/nodes');
      const json = await res.json();
      if (json.success) setNodes(json.nodes);
    } catch {
      toast.error('Could not load your profile graph.');
    } finally {
      setLoading(false);
    }
  }, []);

  // eslint-disable-next-line react-hooks/set-state-in-effect
  useEffect(() => { void load(); }, [load]);

  async function add() {
    if (!text.trim() || busy) return;
    setBusy(true);
    try {
      const res = await fetch('/api/profile/nodes', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ kind, text }),
      });
      const json = await res.json();
      if (!json.success) toast.error(json.error ?? 'Could not add.');
      else { setText(''); await load(); }
    } finally {
      setBusy(false);
    }
  }

  async function remove(id: string) {
    setNodes((n) => n.filter((x) => x.id !== id)); // optimistic
    await fetch(`/api/profile/nodes?id=${id}`, { method: 'DELETE' }).catch(() => {});
  }

  async function runImport() {
    if (!importBox.trim() || busy) return;
    setBusy(true);
    const id = toast.loading('Importing…');
    try {
      const res = await fetch('/api/profile/import', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: importBox, source: 'linkedin_import' }),
      });
      const json = await res.json();
      if (!json.success) toast.error(json.error ?? 'Import failed.', { id });
      else { toast.success(`Imported ${json.count} item(s).`, { id }); setImportBox(''); await load(); }
    } finally {
      setBusy(false);
    }
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle>Profile graph</CardTitle>
        <CardDescription>
          Structured facts, experiences and saved answers. The agent ranks these per job and the
          auto-apply worker fills forms from them — so the more you add, the better the match.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-6">
        {/* Import */}
        <div>
          <Label htmlFor="import" className="mb-1.5 block">Import from LinkedIn / paste text</Label>
          <Textarea id="import" value={importBox} onChange={(e) => setImportBox(e.target.value)}
            placeholder="Paste your LinkedIn profile or any CV text — each paragraph becomes an experience node." className="min-h-28" />
          <Button type="button" variant="outline" size="sm" className="mt-2" disabled={busy || !importBox.trim()} onClick={runImport}>
            Import
          </Button>
        </div>

        {/* Add one */}
        <div className="flex flex-col gap-2 sm:flex-row">
          <select value={kind} onChange={(e) => setKind(e.target.value)} className="rounded-md border border-border bg-card px-3 py-2 text-sm" aria-label="Node kind">
            {KINDS.map((k) => <option key={k} value={k}>{KIND_LABEL[k]}</option>)}
          </select>
          <Input value={text} onChange={(e) => setText(e.target.value)} placeholder="Add a fact, experience, preference…" className="flex-1" />
          <Button type="button" disabled={busy || !text.trim()} onClick={add}>Add</Button>
        </div>

        {/* List */}
        {loading ? (
          <div className="space-y-2"><Skeleton className="h-8 w-full" /><Skeleton className="h-8 w-full" /></div>
        ) : nodes.length === 0 ? (
          <p className="text-sm text-muted-foreground">No nodes yet. Import your profile or add items above.</p>
        ) : (
          <div className="space-y-5">
            {KINDS.filter((k) => nodes.some((n) => n.kind === k)).map((k) => (
              <div key={k}>
                <p className="mb-1.5 text-xs font-medium uppercase tracking-wide text-muted-foreground">{KIND_LABEL[k]}</p>
                <ul className="space-y-1.5">
                  {nodes.filter((n) => n.kind === k).map((n) => (
                    <li key={n.id} className="flex items-start justify-between gap-3 rounded-md border border-border bg-card px-3 py-2">
                      <span className="text-sm text-foreground/90">{n.key ? `${n.key}: ` : ''}{n.value?.text}</span>
                      <button onClick={() => remove(n.id)} aria-label="Delete" className="shrink-0 text-muted-foreground hover:text-destructive">
                        <Trash2 className="size-4" />
                      </button>
                    </li>
                  ))}
                </ul>
              </div>
            ))}
          </div>
        )}
      </CardContent>
    </Card>
  );
}
