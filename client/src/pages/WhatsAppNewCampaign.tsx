import { useState, useMemo } from "react";
import { useLocation } from "wouter";
import { useQuery, useQueries, useMutation } from "@tanstack/react-query";
import { queryClient, apiRequest } from "@/lib/queryClient";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { Switch } from "@/components/ui/switch";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Badge } from "@/components/ui/badge";
import { Checkbox } from "@/components/ui/checkbox";
import { Separator } from "@/components/ui/separator";
import { useToast } from "@/hooks/use-toast";
import {
  ArrowLeft, Megaphone, FileCode2, Users, Calendar, Bot,
  MessageSquare, Send, Clock, Sparkles,
} from "lucide-react";

interface Template {
  id: string;
  name: string;
  status: string;
  paramCount: number;
  bodyText: string;
  msg91TemplateId?: string | null;
}

interface Group {
  id: string;
  name: string;
  contactCount: number;
}

interface Contact {
  id: string;
  name: string;
  phone: string;
  attributes?: Record<string, string>;
}

function interpolatePreview(body: string, params: string[]): string {
  let result = body;
  for (let i = 0; i < params.length; i++) {
    const val = params[i]?.trim() || `{{${i + 1}}}`;
    result = result.replace(new RegExp(`\\{\\{\\s*${i + 1}\\s*\\}\\}`, "g"), val);
  }
  return result;
}

function SectionCard({ icon, title, children }: { icon: React.ReactNode; title: string; children: React.ReactNode }) {
  return (
    <Card>
      <CardHeader className="pb-3 pt-4 px-5">
        <CardTitle className="text-base flex items-center gap-2 text-gray-800">
          {icon}
          {title}
        </CardTitle>
      </CardHeader>
      <CardContent className="px-5 pb-5 space-y-3">
        {children}
      </CardContent>
    </Card>
  );
}

const ALWAYS_AVAILABLE = [
  { key: "name", label: "Name" },
  { key: "phone", label: "Phone" },
];

function FieldChips({
  extraKeys,
  onInsert,
}: {
  extraKeys: string[];
  onInsert: (placeholder: string) => void;
}) {
  const all = [
    ...ALWAYS_AVAILABLE,
    ...extraKeys.filter(k => !["name", "phone"].includes(k)).map(k => ({ key: k, label: k })),
  ];
  return (
    <div className="flex flex-wrap gap-1.5 mt-1.5">
      <span className="text-xs text-gray-400 self-center">Insert field:</span>
      {all.map(f => (
        <button
          key={f.key}
          type="button"
          onClick={() => onInsert(`{{${f.key}}}`)}
          className="inline-flex items-center rounded-full border border-dashed border-emerald-400 bg-emerald-50 px-2.5 py-0.5 text-xs font-mono text-emerald-800 hover:bg-emerald-100 hover:border-emerald-500 transition-colors cursor-pointer"
        >
          {`{{${f.key}}}`}
        </button>
      ))}
    </div>
  );
}

export default function WhatsAppNewCampaign() {
  const [, setLocation] = useLocation();
  const { toast } = useToast();

  const [name, setName] = useState("");
  const [templateId, setTemplateId] = useState("");
  const [selectedGroups, setSelectedGroups] = useState<string[]>([]);
  const [params, setParams] = useState<string[]>([]);
  const [scheduleAt, setScheduleAt] = useState("");
  const [aiEnabled, setAiEnabled] = useState(true);
  const [aiAgentName, setAiAgentName] = useState("Sales Agent");
  const [aiSystemPrompt, setAiSystemPrompt] = useState("");
  const [aiUseFaqs, setAiUseFaqs] = useState(true);
  const [aiUseDocs, setAiUseDocs] = useState(true);
  const [aiUseProducts, setAiUseProducts] = useState(true);

  const { data: templates = [] } = useQuery<Template[]>({ queryKey: ["/api/whatsapp/templates"] });
  const { data: groups = [] } = useQuery<Group[]>({ queryKey: ["/api/whatsapp/contact-groups"] });

  // Fetch a sample of contacts from each selected group to discover attribute keys
  const contactSampleQueries = useQueries({
    queries: selectedGroups.map(groupId => ({
      queryKey: ["/api/whatsapp/contact-groups", groupId, "contacts-sample"],
      queryFn: async () => {
        const res = await apiRequest("GET", `/api/whatsapp/contact-groups/${groupId}/contacts?limit=50`);
        return (Array.isArray(res) ? res : res.contacts ?? []) as Contact[];
      },
      staleTime: 60_000,
    })),
  });

  const extraAttributeKeys = useMemo(() => {
    const keys = new Set<string>();
    for (const q of contactSampleQueries) {
      for (const contact of (q.data ?? [])) {
        for (const k of Object.keys(contact.attributes ?? {})) {
          keys.add(k);
        }
      }
    }
    return Array.from(keys).sort();
  }, [contactSampleQueries]);

  const selectedTemplate = templates.find(t => t.id === templateId);
  const requiredParams = selectedTemplate?.paramCount || 0;

  const totalContacts = groups
    .filter(g => selectedGroups.includes(g.id))
    .reduce((sum, g) => sum + g.contactCount, 0);

  const createMutation = useMutation({
    mutationFn: async () => {
      const padded: string[] = [];
      for (let i = 0; i < requiredParams; i++) padded.push(params[i] ?? "");
      return await apiRequest("POST", "/api/whatsapp/campaigns", {
        name, templateId, groupIds: selectedGroups, templateParams: padded,
        scheduledAt: scheduleAt || null,
        aiEnabled, aiAgentName, aiSystemPrompt,
        aiUseFaqs, aiUseDocs, aiUseProducts,
      });
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["/api/whatsapp/campaigns"] });
      toast({ title: "Campaign created" });
      setLocation("/admin/whatsapp-campaigns");
    },
    onError: (e: any) => toast({ title: "Failed", description: e.message, variant: "destructive" }),
  });

  const canCreate = name.trim() && templateId && selectedGroups.length > 0;

  return (
    <div className="min-h-screen bg-gray-50 flex flex-col">
      {/* Top bar */}
      <div className="sticky top-0 z-10 bg-white border-b px-6 py-3 flex items-center gap-3 shadow-sm">
        <Button variant="ghost" size="sm" onClick={() => setLocation("/admin/whatsapp-campaigns")} className="gap-1.5 text-gray-600">
          <ArrowLeft className="h-4 w-4" /> Back
        </Button>
        <Separator orientation="vertical" className="h-5" />
        <Megaphone className="h-5 w-5 text-emerald-600" />
        <h1 className="text-lg font-semibold">New WhatsApp Campaign</h1>
      </div>

      {/* Body */}
      <div className="flex-1 p-6 max-w-6xl mx-auto w-full">
        <div className="grid grid-cols-1 lg:grid-cols-[1fr_340px] gap-6 items-start">

          {/* Left: form */}
          <div className="space-y-4">

            {/* Campaign basics */}
            <SectionCard icon={<Megaphone className="h-4 w-4 text-emerald-600" />} title="Campaign basics">
              <div>
                <label className="text-sm font-medium text-gray-700">Campaign name <span className="text-red-500">*</span></label>
                <Input
                  className="mt-1"
                  value={name}
                  onChange={e => setName(e.target.value)}
                  placeholder="Diwali offer 2026"
                  data-testid="input-campaign-name"
                />
              </div>
            </SectionCard>

            {/* Template */}
            <SectionCard icon={<FileCode2 className="h-4 w-4 text-blue-600" />} title="Template">
              <div>
                <label className="text-sm font-medium text-gray-700">Choose template <span className="text-red-500">*</span></label>
                <Select value={templateId} onValueChange={v => { setTemplateId(v); setParams([]); }}>
                  <SelectTrigger className="mt-1" data-testid="select-campaign-template">
                    <SelectValue placeholder="Select a template" />
                  </SelectTrigger>
                  <SelectContent>
                    {templates.length === 0 && (
                      <div className="p-3 text-sm text-gray-500">
                        No templates yet — add one on the Templates page first.
                      </div>
                    )}
                    {templates.map(t => (
                      <SelectItem key={t.id} value={t.id}>
                        <span className="font-mono">{t.name}</span>
                        <span className="ml-2 text-gray-500 text-xs">· {t.paramCount} param{t.paramCount !== 1 ? "s" : ""}</span>
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>

            </SectionCard>

            {/* Template parameters — only shown when template has params */}
            {requiredParams > 0 && (
              <SectionCard icon={<Sparkles className="h-4 w-4 text-amber-500" />} title="Template parameters">
                <p className="text-xs text-gray-500">
                  Type a fixed value like <code className="bg-gray-100 px-1 rounded">"50%"</code>, or click a field chip below to personalise per contact (e.g. each person's name).
                </p>
                {selectedGroups.length === 0 && (
                  <p className="text-xs text-amber-700 bg-amber-50 border border-amber-200 rounded px-2 py-1.5">
                    Select a contact group above to see available contact fields.
                  </p>
                )}
                {Array.from({ length: requiredParams }).map((_, i) => (
                  <div key={i}>
                    <label className="text-xs text-gray-500 mb-1 block">
                      Parameter {i + 1} <span className="font-mono text-gray-400">{`{{${i + 1}}}`}</span>
                    </label>
                    <Input
                      value={params[i] || ""}
                      onChange={e => {
                        const next = [...params];
                        next[i] = e.target.value;
                        setParams(next);
                      }}
                      placeholder={`e.g. {{name}} or "Diwali Offer"`}
                      data-testid={`input-param-${i}`}
                    />
                    <FieldChips
                      extraKeys={extraAttributeKeys}
                      onInsert={placeholder => {
                        const next = [...params];
                        next[i] = placeholder;
                        setParams(next);
                      }}
                    />
                  </div>
                ))}
              </SectionCard>
            )}

            {/* Audience */}
            <SectionCard icon={<Users className="h-4 w-4 text-purple-600" />} title="Audience">
              <div>
                <label className="text-sm font-medium text-gray-700">Contact groups <span className="text-red-500">*</span></label>
                <p className="text-xs text-gray-500 mt-0.5 mb-2">Select one or more groups to receive this campaign.</p>
                <div className="border rounded-lg divide-y">
                  {groups.length === 0 && (
                    <div className="text-sm text-gray-500 p-4 text-center">No groups yet — create a contact group first.</div>
                  )}
                  {groups.map(g => (
                    <label key={g.id} className="flex items-center gap-3 px-4 py-3 hover:bg-gray-50 cursor-pointer transition-colors">
                      <Checkbox
                        checked={selectedGroups.includes(g.id)}
                        onCheckedChange={(checked) => {
                          setSelectedGroups(prev => checked ? [...prev, g.id] : prev.filter(x => x !== g.id));
                        }}
                        data-testid={`checkbox-group-${g.id}`}
                      />
                      <Users className="h-4 w-4 text-gray-400 shrink-0" />
                      <span className="flex-1 text-sm font-medium">{g.name}</span>
                      <Badge variant="outline" className="text-xs font-normal">{g.contactCount} contacts</Badge>
                    </label>
                  ))}
                </div>
                {selectedGroups.length > 0 && (
                  <p className="text-xs text-emerald-700 font-medium mt-1.5">
                    {selectedGroups.length} group{selectedGroups.length !== 1 ? "s" : ""} selected · ~{totalContacts} recipients
                  </p>
                )}
              </div>
            </SectionCard>

            {/* Schedule */}
            <SectionCard icon={<Calendar className="h-4 w-4 text-amber-600" />} title="Schedule">
              <div>
                <label className="text-sm font-medium text-gray-700">Send at (optional)</label>
                <Input
                  className="mt-1"
                  type="datetime-local"
                  value={scheduleAt}
                  onChange={e => setScheduleAt(e.target.value)}
                  data-testid="input-schedule"
                />
                <p className="text-xs text-gray-500 mt-1 flex items-center gap-1">
                  <Clock className="h-3 w-3" />
                  Leave blank to send immediately when you click "Send Now" on the campaigns list.
                </p>
              </div>
            </SectionCard>

            {/* AI replies */}
            <SectionCard icon={<Bot className="h-4 w-4 text-indigo-600" />} title="AI replies">
              <div className="flex items-center justify-between">
                <div>
                  <div className="text-sm font-medium text-gray-700">AI replies on inbound messages</div>
                  <div className="text-xs text-gray-500 mt-0.5">When a recipient replies, an AI agent negotiates using your knowledge base.</div>
                </div>
                <Switch checked={aiEnabled} onCheckedChange={setAiEnabled} data-testid="switch-ai-enabled" />
              </div>

              {aiEnabled && (
                <>
                  <Separator />
                  <div>
                    <label className="text-sm font-medium text-gray-700">Agent name</label>
                    <Input
                      className="mt-1"
                      value={aiAgentName}
                      onChange={e => setAiAgentName(e.target.value)}
                      placeholder="Sales Agent"
                    />
                  </div>
                  <div>
                    <label className="text-sm font-medium text-gray-700">Custom persona / instructions <span className="text-gray-400 font-normal">(optional)</span></label>
                    <Textarea
                      className="mt-1"
                      value={aiSystemPrompt}
                      onChange={e => setAiSystemPrompt(e.target.value)}
                      rows={4}
                      placeholder="You are a warm sales rep promoting our Diwali offer. Goal: get them to book a demo. Allowed discount: up to 15%..."
                    />
                  </div>
                  <div>
                    <label className="text-sm font-medium text-gray-700 block mb-2">Knowledge base sources</label>
                    <div className="grid grid-cols-3 gap-2">
                      <label className="flex items-center gap-2 text-sm border rounded-lg px-3 py-2 hover:bg-gray-50 cursor-pointer">
                        <Checkbox checked={aiUseFaqs} onCheckedChange={c => setAiUseFaqs(!!c)} />
                        FAQs
                      </label>
                      <label className="flex items-center gap-2 text-sm border rounded-lg px-3 py-2 hover:bg-gray-50 cursor-pointer">
                        <Checkbox checked={aiUseDocs} onCheckedChange={c => setAiUseDocs(!!c)} />
                        Training docs
                      </label>
                      <label className="flex items-center gap-2 text-sm border rounded-lg px-3 py-2 hover:bg-gray-50 cursor-pointer">
                        <Checkbox checked={aiUseProducts} onCheckedChange={c => setAiUseProducts(!!c)} />
                        Products
                      </label>
                    </div>
                  </div>
                </>
              )}
            </SectionCard>

          </div>

          {/* Right: sticky preview */}
          <div className="lg:sticky lg:top-[60px] space-y-4">
            <Card className="overflow-hidden">
              <CardHeader className="bg-emerald-600 py-3 px-4">
                <CardTitle className="text-white text-sm flex items-center gap-2">
                  <MessageSquare className="h-4 w-4" /> Message preview
                </CardTitle>
              </CardHeader>
              <CardContent className="p-4 bg-[#e5ddd5] min-h-[180px]">
                {selectedTemplate ? (
                  <div className="bg-white rounded-lg rounded-tl-none shadow-sm p-3 max-w-[90%] text-sm text-gray-800 whitespace-pre-wrap leading-relaxed">
                    {interpolatePreview(selectedTemplate.bodyText, params)}
                  </div>
                ) : (
                  <div className="flex flex-col items-center justify-center h-32 text-center text-gray-500 text-sm gap-2">
                    <MessageSquare className="h-6 w-6 text-gray-300" />
                    Select a template to see the preview
                  </div>
                )}
              </CardContent>
            </Card>

            {/* Campaign summary */}
            <Card>
              <CardHeader className="pb-2 pt-4 px-4">
                <CardTitle className="text-sm text-gray-700 flex items-center gap-2">
                  <Sparkles className="h-4 w-4 text-amber-500" /> Campaign summary
                </CardTitle>
              </CardHeader>
              <CardContent className="px-4 pb-4 space-y-2 text-sm">
                <div className="flex justify-between">
                  <span className="text-gray-500">Template</span>
                  <span className="font-mono font-medium text-right truncate max-w-[160px]">
                    {selectedTemplate ? selectedTemplate.name : <span className="text-gray-400 font-sans font-normal">—</span>}
                  </span>
                </div>
                <div className="flex justify-between">
                  <span className="text-gray-500">Groups</span>
                  <span className="font-medium">{selectedGroups.length > 0 ? `${selectedGroups.length} selected` : <span className="text-gray-400">—</span>}</span>
                </div>
                <div className="flex justify-between">
                  <span className="text-gray-500">Recipients</span>
                  <span className="font-medium text-emerald-700">{totalContacts > 0 ? `~${totalContacts}` : <span className="text-gray-400">—</span>}</span>
                </div>
                <div className="flex justify-between">
                  <span className="text-gray-500">Schedule</span>
                  <span className="font-medium">{scheduleAt ? new Date(scheduleAt).toLocaleString([], { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" }) : <span className="text-gray-400">Send manually</span>}</span>
                </div>
                <div className="flex justify-between">
                  <span className="text-gray-500">AI replies</span>
                  <span className={`font-medium ${aiEnabled ? "text-indigo-700" : "text-gray-400"}`}>{aiEnabled ? `On · ${aiAgentName}` : "Off"}</span>
                </div>
              </CardContent>
            </Card>
          </div>

        </div>
      </div>

      {/* Sticky bottom action bar */}
      <div className="sticky bottom-0 bg-white border-t px-6 py-3 flex items-center justify-between shadow-[0_-2px_8px_rgba(0,0,0,0.06)]">
        <div className="text-sm text-gray-500">
          {!canCreate && <span>Fill in name, template, and at least one group to continue.</span>}
          {canCreate && <span className="text-emerald-700 font-medium">Ready to create &mdash; {totalContacts} recipients in {selectedGroups.length} group{selectedGroups.length !== 1 ? "s" : ""}.</span>}
        </div>
        <div className="flex items-center gap-2">
          <Button variant="outline" onClick={() => setLocation("/admin/whatsapp-campaigns")}>
            Cancel
          </Button>
          <Button
            disabled={!canCreate || createMutation.isPending}
            onClick={() => createMutation.mutate()}
            data-testid="button-create-campaign"
            className="gap-1.5"
          >
            {createMutation.isPending ? (
              "Creating..."
            ) : scheduleAt ? (
              <><Clock className="h-4 w-4" /> Schedule Campaign</>
            ) : (
              <><Send className="h-4 w-4" /> Create Draft</>
            )}
          </Button>
        </div>
      </div>
    </div>
  );
}
