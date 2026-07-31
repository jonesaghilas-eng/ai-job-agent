'use client';

import { useCallback, useEffect, useState } from 'react';
import { toast } from 'sonner';
import { Plus, Trash2, Save, FileText, ShieldCheck, AlertCircle, User, Contact, GraduationCap, Briefcase, Star, Languages, FileArchive, PenTool, MessageSquare, ClipboardCheck } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle, CardDescription } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Textarea } from '@/components/ui/textarea';
import { Label } from '@/components/ui/label';
import { Skeleton } from '@/components/ui/skeleton';
import { Alert, AlertTitle, AlertDescription } from '@/components/ui/alert';
import { Separator } from '@/components/ui/separator';
import { Badge } from '@/components/ui/badge';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import type { Profile } from '@/lib/profile';
import type { ProfileCompletenessReport } from '@/lib/profile-completeness';

const emptyPersonal = { name: '', address: '', city: '', postal_code: '', country: '', date_of_birth: '', personal_number: '', citizenship: '' };
const emptyContact = { email: '', phone: '', linkedin: '', github: '', portfolio: '', website: '' };
const emptyEducation = { school: '', degree: '', graduation_year: '', level: '' };
const emptyWork = { employer: '', role: '', years: '', description: '' };

export function ProfileSections() {
  const [saving, setSaving] = useState(false);
  const [sections, setSections] = useState<Profile | null>(null);
  const [report, setReport] = useState<ProfileCompletenessReport | null>(null);

  const refresh = useCallback(async () => {
    const [profileRes, reportRes] = await Promise.all([
      fetch('/api/profile').then((r) => r.json()).catch(() => ({ success: false })),
      fetch('/api/profile/completeness').then((r) => r.json()).catch(() => ({ success: false })),
    ]);
    if (profileRes.success) setSections(profileRes.profile?.sections ?? null);
    if (reportRes.success) setReport(reportRes.report ?? null);
  }, []);

  // eslint-disable-next-line react-hooks/set-state-in-effect
  useEffect(() => { void refresh(); }, [refresh]);

  const save = async (partial: Record<string, unknown>) => {
    setSaving(true);
    try {
      const res = await fetch('/api/profile', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sections: partial }),
      });
      const data = await res.json();
      if (!res.ok || !data.success) throw new Error(data.error || 'Kunde inte spara.');
      setSections(data.profile?.sections ?? null);
      toast.success('Sparat.');
    } catch (e) {
      toast.error(e instanceof Error ? e.message : 'Kunde inte spara.');
    } finally {
      setSaving(false);
    }
  };

  if (sections === null) {
    return <div className="space-y-4"><Skeleton className="h-8 w-1/3" /><Skeleton className="h-40 w-full" /></div>;
  }

  return (
    <div className="space-y-6">
      <CompletenessReport report={report} />
      <Tabs defaultValue="personal" className="gap-4">
        <TabsList className="h-auto w-full flex-wrap justify-start gap-1 bg-transparent p-0" variant="line">
          <TabsTrigger value="personal" className="h-9 px-3"><User className="size-4" /> Personligt</TabsTrigger>
          <TabsTrigger value="contact" className="h-9 px-3"><Contact className="size-4" /> Kontakt</TabsTrigger>
          <TabsTrigger value="facts" className="h-9 px-3"><ClipboardCheck className="size-4" /> Fakta</TabsTrigger>
          <TabsTrigger value="education" className="h-9 px-3"><GraduationCap className="size-4" /> Utbildning</TabsTrigger>
          <TabsTrigger value="work" className="h-9 px-3"><Briefcase className="size-4" /> Erfarenhet</TabsTrigger>
          <TabsTrigger value="skills" className="h-9 px-3"><Star className="size-4" /> Kompetenser</TabsTrigger>
          <TabsTrigger value="languages" className="h-9 px-3"><Languages className="size-4" /> Språk</TabsTrigger>
          <TabsTrigger value="documents" className="h-9 px-3"><FileArchive className="size-4" /> Dokument</TabsTrigger>
          <TabsTrigger value="coverLetters" className="h-9 px-3"><PenTool className="size-4" /> Brev</TabsTrigger>
          <TabsTrigger value="answers" className="h-9 px-3"><MessageSquare className="size-4" /> Svar</TabsTrigger>
        </TabsList>

        <TabsContent value="personal" className="space-y-4">
          <SectionCard title="Personlig information" description="Din adress, medborgarskap och andra obligatoriska uppgifter.">
            <ObjectForm value={sections.personal} defaults={emptyPersonal} onSave={(v) => save({ personal: v })} saving={saving} />
          </SectionCard>
        </TabsContent>

        <TabsContent value="contact" className="space-y-4">
          <SectionCard title="Kontaktuppgifter" description="E-post, telefon, LinkedIn, GitHub och portfolio.">
            <ObjectForm value={sections.contact} defaults={emptyContact} onSave={(v) => save({ contact: v })} saving={saving} />
          </SectionCard>
        </TabsContent>

        <TabsContent value="facts" className="space-y-4">
          <SectionCard title="Sparad profilfakta" description="Verifierade uppgifter och information du lämnat i onboarding. Nexus använder bara verifierade fakta i ansökningar.">
            <ProfileFacts facts={sections.facts ?? []} />
          </SectionCard>
        </TabsContent>

        <TabsContent value="education" className="space-y-4">
          <SectionCard title="Utbildning" description="Lägg till en eller flera utbildningar.">
            <ListForm
              items={sections.education}
              empty={emptyEducation}
              labels={{ school: 'Skola/universitet', degree: 'Examen/program', graduation_year: 'Examensår', level: 'Nivå' }}
              onSave={(v) => save({ education: v })}
              saving={saving}
            />
          </SectionCard>
        </TabsContent>

        <TabsContent value="work" className="space-y-4">
          <SectionCard title="Arbetslivserfarenhet" description="Lägg till tidigare roller.">
            <ListForm
              items={sections.work}
              empty={emptyWork}
              labels={{ employer: 'Arbetsgivare', role: 'Roll', years: 'År', description: 'Beskrivning' }}
              onSave={(v) => save({ work: v })}
              saving={saving}
            />
          </SectionCard>
        </TabsContent>

        <TabsContent value="skills" className="space-y-4">
          <SectionCard title="Kompetenser" description="T.ex. TypeScript, projektledning, försäljning.">
            <TagList items={sections.skills.map((s) => s.name)} onSave={(v) => save({ skills: v.map((name) => ({ name })) })} saving={saving} />
          </SectionCard>
        </TabsContent>

        <TabsContent value="languages" className="space-y-4">
          <SectionCard title="Språk" description="T.ex. Svenska, Engelska.">
            <TagList items={sections.languages.map((l) => l.name)} onSave={(v) => save({ languages: v.map((name) => ({ name })) })} saving={saving} />
          </SectionCard>
        </TabsContent>

        <TabsContent value="documents" className="space-y-4">
          <DocumentsSection documents={sections.documents} onChange={refresh} />
        </TabsContent>

        <TabsContent value="coverLetters" className="space-y-4">
          <SectionCard title="Personliga brev" description="Mallar som workern kan utgå ifrån.">
            <CoverLetterList items={sections.coverLetters} onSave={(v) => save({ coverLetters: v })} saving={saving} />
          </SectionCard>
        </TabsContent>

        <TabsContent value="answers" className="space-y-4">
          <SectionCard title="Återanvändbara svar" description="Frågor och svar som ofta dyker upp i ansökningsformulär.">
            <AnswerList items={sections.answers} onSave={(v) => save({ answers: v })} saving={saving} />
          </SectionCard>
        </TabsContent>
      </Tabs>
    </div>
  );
}

function ProfileFacts({ facts }: { facts: NonNullable<Profile['facts']> }) {
  if (facts.length === 0) {
    return <Alert><AlertCircle className="size-4" /><AlertTitle>Inga sparade fakta ännu</AlertTitle><AlertDescription>Slutför onboarding eller granska fakta för att bygga din ansökningsprofil.</AlertDescription></Alert>;
  }
  return (
    <div className="space-y-3">
      {facts.map((fact) => (
        <div key={`${fact.origin}:${fact.key}`} className="rounded-lg border px-4 py-3">
          <div className="flex items-center justify-between gap-3">
            <p className="text-sm font-medium capitalize">{fact.key.replace(/_/g, ' ')}</p>
            <Badge variant={fact.origin === 'VERIFIED_FACT' ? 'default' : 'secondary'}>
              {fact.origin === 'VERIFIED_FACT' ? 'Verifierad' : 'Onboarding'}
            </Badge>
          </div>
          <p className="mt-1 whitespace-pre-wrap text-sm text-muted-foreground">{fact.value}</p>
        </div>
      ))}
    </div>
  );
}

function SectionCard({ title, description, children }: { title: string; description: string; children: React.ReactNode }) {
  return (
    <Card>
      <CardHeader>
        <CardTitle>{title}</CardTitle>
        <CardDescription>{description}</CardDescription>
      </CardHeader>
      <CardContent>{children}</CardContent>
    </Card>
  );
}

function ObjectForm({ value, defaults, onSave, saving }: { value: Record<string, string | undefined>; defaults: Record<string, string>; onSave: (v: Record<string, string>) => void; saving: boolean }) {
  const [draft, setDraft] = useState<Record<string, string>>({ ...defaults, ...value } as Record<string, string>);
  return (
    <div className="space-y-4">
      <div className="grid gap-4 sm:grid-cols-2">
        {Object.entries(defaults).map(([key]) => (
          <div key={key}>
            <Label className="text-xs capitalize">{key.replace(/_/g, ' ')}</Label>
            <Input value={draft[key] ?? ''} onChange={(e) => setDraft((d) => ({ ...d, [key]: e.target.value }))} />
          </div>
        ))}
      </div>
      <Button type="button" disabled={saving} onClick={() => onSave(draft)}><Save className="size-4" /> {saving ? 'Sparar…' : 'Spara'}</Button>
    </div>
  );
}

function ListForm({ items, empty, labels, onSave, saving }: { items: Record<string, string | undefined>[]; empty: Record<string, string>; labels: Record<string, string>; onSave: (v: Record<string, string>[]) => void; saving: boolean }) {
  const normalize = (i: Record<string, string | undefined>) => Object.fromEntries(Object.keys(empty).map((k) => [k, i[k] ?? empty[k]])) as Record<string, string>;
  const [draft, setDraft] = useState<Record<string, string>[]>(items.length ? items.map(normalize) : [{ ...empty }]);
  const add = () => setDraft((d) => [...d, { ...empty }]);
  const remove = (i: number) => setDraft((d) => d.filter((_, idx) => idx !== i));
  const set = (i: number, key: string, val: string) => setDraft((d) => d.map((item, idx) => idx === i ? { ...item, [key]: val } : item));
  return (
    <div className="space-y-4">
      {draft.map((item, i) => (
        <div key={i} className="rounded-lg border p-4 space-y-3">
          <div className="grid gap-3 sm:grid-cols-2">
            {Object.entries(labels).map(([key, label]) => (
              <div key={key}>
                <Label className="text-xs">{label}</Label>
                <Input value={item[key] ?? ''} onChange={(e) => set(i, key, e.target.value)} />
              </div>
            ))}
          </div>
          <Button type="button" variant="ghost" size="sm" onClick={() => remove(i)}><Trash2 className="size-4" /> Ta bort</Button>
        </div>
      ))}
      <div className="flex gap-2">
        <Button type="button" variant="outline" onClick={add}><Plus className="size-4" /> Lägg till</Button>
        <Button type="button" disabled={saving} onClick={() => onSave(draft)}><Save className="size-4" /> {saving ? 'Sparar…' : 'Spara'}</Button>
      </div>
    </div>
  );
}

function TagList({ items, onSave, saving }: { items: string[]; onSave: (v: string[]) => void; saving: boolean }) {
  const [text, setText] = useState(items.join(', '));
  return (
    <div className="space-y-3">
      <Textarea value={text} onChange={(e) => setText(e.target.value)} placeholder="Komma-separerad lista" />
      <Button type="button" disabled={saving} onClick={() => onSave(text.split(',').map((s) => s.trim()).filter(Boolean))}><Save className="size-4" /> {saving ? 'Sparar…' : 'Spara'}</Button>
    </div>
  );
}

function CoverLetterList({ items, onSave, saving }: { items: { title: string; text: string; id?: string }[]; onSave: (v: { title: string; text: string; id?: string }[]) => void; saving: boolean }) {
  const [draft, setDraft] = useState<{ title: string; text: string; id?: string }[]>(items.length ? items : [{ title: '', text: '' }]);
  const add = () => setDraft((d) => [...d, { title: '', text: '' }]);
  const remove = (i: number) => setDraft((d) => d.filter((_, idx) => idx !== i));
  const set = (i: number, key: 'title' | 'text', val: string) => setDraft((d) => d.map((item, idx) => idx === i ? { ...item, [key]: val } : item));
  return (
    <div className="space-y-4">
      {draft.map((item, i) => (
        <div key={i} className="rounded-lg border p-4 space-y-3">
          <Input value={item.title} onChange={(e) => set(i, 'title', e.target.value)} placeholder="Titel" />
          <Textarea value={item.text} onChange={(e) => set(i, 'text', e.target.value)} placeholder="Personligt brev" />
          <Button type="button" variant="ghost" size="sm" onClick={() => remove(i)}><Trash2 className="size-4" /> Ta bort</Button>
        </div>
      ))}
      <div className="flex gap-2">
        <Button type="button" variant="outline" onClick={add}><Plus className="size-4" /> Lägg till</Button>
        <Button type="button" disabled={saving} onClick={() => onSave(draft)}><Save className="size-4" /> {saving ? 'Sparar…' : 'Spara'}</Button>
      </div>
    </div>
  );
}

function AnswerList({ items, onSave, saving }: { items: { question: string; answer: string; id?: string }[]; onSave: (v: { question: string; answer: string; id?: string }[]) => void; saving: boolean }) {
  const [draft, setDraft] = useState<{ question: string; answer: string; id?: string }[]>(items.length ? items : [{ question: '', answer: '' }]);
  const add = () => setDraft((d) => [...d, { question: '', answer: '' }]);
  const remove = (i: number) => setDraft((d) => d.filter((_, idx) => idx !== i));
  const set = (i: number, key: 'question' | 'answer', val: string) => setDraft((d) => d.map((item, idx) => idx === i ? { ...item, [key]: val } : item));
  return (
    <div className="space-y-4">
      {draft.map((item, i) => (
        <div key={i} className="rounded-lg border p-4 space-y-3">
          <Input value={item.question} onChange={(e) => set(i, 'question', e.target.value)} placeholder="Fråga" />
          <Textarea value={item.answer} onChange={(e) => set(i, 'answer', e.target.value)} placeholder="Svar" />
          <Button type="button" variant="ghost" size="sm" onClick={() => remove(i)}><Trash2 className="size-4" /> Ta bort</Button>
        </div>
      ))}
      <div className="flex gap-2">
        <Button type="button" variant="outline" onClick={add}><Plus className="size-4" /> Lägg till</Button>
        <Button type="button" disabled={saving} onClick={() => onSave(draft)}><Save className="size-4" /> {saving ? 'Sparar…' : 'Spara'}</Button>
      </div>
    </div>
  );
}

function DocumentsSection({ documents, onChange }: { documents: { id: string; name: string; filename: string; mime: string; type: string }[]; onChange: () => void }) {
  const [uploading, setUploading] = useState(false);
  const [type, setType] = useState('other');
  const [name, setName] = useState('');

  const upload = async (e: React.FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const form = e.currentTarget;
    const input = form.querySelector('input[type=file]') as HTMLInputElement;
    const file = input.files?.[0];
    if (!file) return;
    setUploading(true);
    const fd = new FormData();
    fd.append('file', file);
    fd.append('type', type);
    fd.append('name', name || file.name);
    try {
      const res = await fetch('/api/profile/documents', { method: 'POST', body: fd });
      const data = await res.json();
      if (!res.ok || !data.success) throw new Error(data.error || 'Kunde inte ladda upp.');
      toast.success('Dokument uppladdat.');
      input.value = '';
      setName('');
      onChange();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Kunde inte ladda upp.');
    } finally {
      setUploading(false);
    }
  };

  const remove = async (id: string) => {
    if (!confirm('Ta bort dokumentet?')) return;
    const res = await fetch(`/api/profile/documents?id=${encodeURIComponent(id)}`, { method: 'DELETE' });
    if (!res.ok) return toast.error('Kunde inte ta bort.');
    toast.success('Dokument borttaget.');
    onChange();
  };

  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2"><FileText className="size-5" /> Dokument</CardTitle>
        <CardDescription>CV, personliga brev, certifikat och andra dokument som kan bifogas ansökningar.</CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        <form onSubmit={upload} className="space-y-3">
          <div className="grid gap-4 sm:grid-cols-3">
            <Input value={name} onChange={(e) => setName(e.target.value)} placeholder="Namn (valfritt)" />
            <Select value={type} onValueChange={(value) => setType(value ?? 'other')}>
              <SelectTrigger>
                <SelectValue>{(value: string) => ({ other: 'Annat', cover_letter: 'Personligt brev', certificate: 'Certifikat', cv: 'CV' }[value] ?? value)}</SelectValue>
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="other">Annat</SelectItem>
                <SelectItem value="cover_letter">Personligt brev</SelectItem>
                <SelectItem value="certificate">Certifikat</SelectItem>
                <SelectItem value="cv">CV</SelectItem>
              </SelectContent>
            </Select>
            <Input type="file" />
          </div>
          <Button type="submit" disabled={uploading}><Plus className="size-4" /> {uploading ? 'Laddar upp…' : 'Ladda upp'}</Button>
        </form>
        <div className="rounded-xl border">
          {documents.map((doc, i) => (
            <div key={doc.id} className={`flex items-center justify-between p-3 ${i !== documents.length - 1 ? 'border-b' : ''}`}>
              <div className="min-w-0">
                <p className="text-sm font-medium">{doc.name}</p>
                <p className="text-xs text-muted-foreground">{doc.filename} · <Badge variant="outline">{doc.type}</Badge></p>
              </div>
              <div className="flex items-center gap-2">
                <a href={`/api/profile/documents?id=${encodeURIComponent(doc.id)}`} className="text-xs text-brand hover:underline" download>Ladda ner</a>
                {!doc.id.startsWith('user-cv') && <Button size="icon" variant="ghost" onClick={() => remove(doc.id)}><Trash2 className="size-4" /></Button>}
              </div>
            </div>
          ))}
          {documents.length === 0 && <p className="text-sm text-muted-foreground">Inga dokument uppladdade.</p>}
        </div>
      </CardContent>
    </Card>
  );
}

function CompletenessReport({ report }: { report: ProfileCompletenessReport | null }) {
  if (!report) return null;
  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2"><ShieldCheck className="size-5" /> Profilstatus</CardTitle>
        <CardDescription>Obligatoriska fält, valfria fält och uppskattad ATS-kompatibilitet.</CardDescription>
      </CardHeader>
      <CardContent className="space-y-6">
        <div className="grid gap-4 sm:grid-cols-3">
          <div className="rounded-lg border p-4">
            <ShieldCheck className="mb-3 size-5 text-emerald-600" />
            <p className="text-xs text-muted-foreground">Obligatoriskt</p>
            <p className="text-2xl font-semibold">{report.requiredScore}%</p>
          </div>
          <div className="rounded-lg border p-4">
            <Star className="mb-3 size-5 text-sky-600" />
            <p className="text-xs text-muted-foreground">Valfritt</p>
            <p className="text-2xl font-semibold">{report.optionalScore}%</p>
          </div>
          <div className="rounded-lg border p-4">
            <FileText className="mb-3 size-5 text-violet-600" />
            <p className="text-xs text-muted-foreground">ATS-poäng</p>
            <p className="text-2xl font-semibold">{report.atsScore}/100</p>
          </div>
        </div>
        {report.missing.length > 0 && (
          <Alert variant="warning">
            <AlertTitle className="flex items-center gap-2"><AlertCircle className="size-4" aria-hidden="true" /> Saknas</AlertTitle>
            <AlertDescription>{report.missing.join(', ')}</AlertDescription>
          </Alert>
        )}
        {report.atsNotes.length > 0 && (
          <>
            <Separator />
            <ul className="space-y-1 text-sm text-muted-foreground">
              {report.atsNotes.map((note, i) => <li key={i} className="flex items-start gap-2"><span className="mt-2 size-1.5 shrink-0 rounded-full bg-brand" /> {note}</li>)}
            </ul>
          </>
        )}
      </CardContent>
    </Card>
  );
}
