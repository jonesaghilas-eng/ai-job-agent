'use client';

import { useMemo, useState } from 'react';
import { ChevronDown, ChevronUp, FileText, Loader2, Pencil, Save, Sparkles, X } from 'lucide-react';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Textarea } from '@/components/ui/textarea';
import { EmptyState } from '@/components/ui/empty-state';

function ProfileText({ value }: { value: string }) {
  const sections = useMemo(() => {
    const rows = value.split(/\r?\n/).map((line) => line.trim());
    const result: Array<{ title: string; rows: string[] }> = [];
    let current = { title: 'Sammanfattning', rows: [] as string[] };
    for (const row of rows) {
      if (!row || row === 'KANDIDATPROFIL') continue;
      if (/^(Målroller|Styrkor|Relevant erfarenhet|Begränsningar \/ guardrails):$/i.test(row)) {
        if (current.rows.length) result.push(current);
        current = { title: row.replace(/:$/, ''), rows: [] };
      } else if (/^Ton:/i.test(row)) {
        if (current.rows.length) result.push(current);
        result.push({ title: 'Rekommenderad ton', rows: [row.replace(/^Ton:\s*/i, '')] });
        current = { title: '', rows: [] };
      } else {
        current.rows.push(row.replace(/^•\s*/, ''));
      }
    }
    if (current.rows.length) result.push(current);
    return result;
  }, [value]);

  return (
    <div className="space-y-5">
      {sections.map((section) => (
        <section key={section.title} className="min-w-0">
          <h4 className="mb-2 text-xs font-semibold uppercase text-muted-foreground">{section.title}</h4>
          {section.title === 'Sammanfattning' || section.title === 'Rekommenderad ton' ? (
            <p className="break-words text-sm leading-6 text-foreground">{section.rows.join(' ')}</p>
          ) : (
            <ul className="space-y-2">
              {section.rows.map((row, index) => (
                <li key={`${section.title}-${index}`} className="flex min-w-0 items-start gap-2 text-sm leading-6">
                  <span className="mt-2 size-1.5 shrink-0 rounded-full bg-brand" />
                  <span className="min-w-0 break-words">{row}</span>
                </li>
              ))}
            </ul>
          )}
        </section>
      ))}
    </div>
  );
}

export function CvViewer({ initialText, initialCompiled }: { initialText: string; initialCompiled: string }) {
  const [raw, setRaw] = useState(initialText);
  const [compiled, setCompiled] = useState(initialCompiled);
  const [draft, setDraft] = useState(initialText);
  const [editing, setEditing] = useState(false);
  const [showRaw, setShowRaw] = useState(false);
  const [saving, setSaving] = useState(false);

  const save = async () => {
    setSaving(true);
    try {
      const response = await fetch('/api/profile', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ cv_text: draft }),
      });
      const data = await response.json();
      if (!response.ok || !data.success) throw new Error(data.error || 'CV kunde inte sparas.');
      setRaw(draft);
      setCompiled(data.profile?.preferences?.compiled_profile ?? compiled);
      setEditing(false);
      setShowRaw(false);
      toast.success('CV sparat och kandidatprofilen uppdaterad.');
    } catch (error) {
      toast.error(error instanceof Error ? error.message : 'CV kunde inte sparas.');
    } finally {
      setSaving(false);
    }
  };

  return (
    <Card>
      <CardHeader>
        <div className="flex items-start justify-between gap-4">
          <div className="min-w-0">
            <CardTitle className="flex items-center gap-2"><Sparkles className="size-5 text-brand" /> Professionell kandidatprofil</CardTitle>
            <CardDescription>En kompakt, sanningsenlig profil som används i sökning, scoring och ansökningar.</CardDescription>
          </div>
          <Button variant="outline" size="sm" onClick={() => { setDraft(raw); setEditing(true); setShowRaw(true); }} disabled={editing}>
            <Pencil className="size-4" aria-hidden="true" /> Redigera CV
          </Button>
        </div>
      </CardHeader>
      <CardContent className="space-y-6">
        {editing ? (
          <div className="space-y-3">
            <Textarea value={draft} onChange={(event) => setDraft(event.target.value)} className="min-h-[420px] resize-y font-mono text-sm leading-6" />
            <div className="flex justify-end gap-2">
              <Button variant="ghost" onClick={() => { setEditing(false); setDraft(raw); }} disabled={saving}><X className="size-4" aria-hidden="true" /> Avbryt</Button>
              <Button onClick={save} disabled={saving || !draft.trim()}>{saving ? <Loader2 className="size-4 animate-spin" aria-hidden="true" /> : <Save className="size-4" aria-hidden="true" />} Spara och bygg profil</Button>
            </div>
          </div>
        ) : compiled ? (
          <ProfileText value={compiled} />
        ) : (
          <EmptyState
            icon={FileText}
            title="Ingen kandidatprofil ännu"
            description="Kandidatprofilen byggs från ditt CV. Öppna Redigera CV och spara för att skapa den igen."
            action={<Button variant="outline" size="sm" onClick={() => { setDraft(raw); setEditing(true); setShowRaw(true); }}><Pencil className="size-4" aria-hidden="true" /> Redigera CV</Button>}
          />
        )}

        {!editing && raw && (
          <div className="border-t pt-4">
            <Button variant="ghost" size="sm" onClick={() => setShowRaw((value) => !value)} className="flex w-full items-center justify-between px-0 text-left text-sm font-medium">
              <span className="flex items-center gap-2"><FileText className="size-4" aria-hidden="true" /> Original-CV</span>
              {showRaw ? <ChevronUp className="size-4" aria-hidden="true" /> : <ChevronDown className="size-4" aria-hidden="true" />}
            </Button>
            {showRaw && <pre className="mt-3 max-h-[520px] overflow-auto whitespace-pre-wrap break-words rounded-md bg-muted/40 p-4 font-sans text-sm leading-6">{raw}</pre>}
          </div>
        )}
      </CardContent>
    </Card>
  );
}
