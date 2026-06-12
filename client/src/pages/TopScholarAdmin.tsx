import { useState, useEffect } from "react";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Label } from "@/components/ui/label";
import { Input } from "@/components/ui/input";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { Switch } from "@/components/ui/switch";
import { Badge } from "@/components/ui/badge";
import { useToast } from "@/hooks/use-toast";
import * as XLSX from "xlsx";
import { GraduationCap, Loader2, RefreshCw, Upload, Users, Settings, BookOpen, Database, CloudDownload, Clock, KeyRound, Power, Workflow, ArrowRight, MessageSquare, FileSpreadsheet, Download, X } from "lucide-react";

interface TopScholarConfig {
  ragEnabled: boolean;
  uatPlainCpId: boolean;
  contentDbUrl: string;
  contentDbName: string;
  contentDbIndex: string;
  storeType: "pgvector" | "mongodb";
  apiBaseUrl: string;
  hasApiToken: boolean;
  autoSyncEnabled: boolean;
  syncMode: "sample" | "full";
  syncIntervalMinutes: number;
  hasTokenSecret: boolean;
}

interface PlanIdRow {
  id: string;
  planId: string;
  enabled: string;
  lastStatus: string;
  lastError: string | null;
  lastCpId: string | null;
  lastCpName: string | null;
  lastSyncedAt: string | null;
  updatedAt: string;
}

interface CpMapping {
  id: string;
  cpId: string;
  board: string | null;
  medium: string | null;
  grade: string | null;
  label: string | null;
  updatedAt: string;
}

interface MappingRowInput {
  cpId: string;
  board: string | null;
  medium: string | null;
  grade: string | null;
  label: string | null;
}

interface SyncRow {
  cpId: string;
  status: string;
  syncMode: string;
  storeType: string;
  chunkCount: number;
  noteCount: number;
  transcriptCount: number;
  questionCount: number;
  processedCount: number;
  totalCount: number;
  lastError: string | null;
  lastSyncedAt: string | null;
  updatedAt: string;
}

interface StudentRow {
  conversationId: string;
  studentName: string | null;
  studentId: string | null;
  cpId: string | null;
  curriculumLabel: string;
  updatedAt: string;
}

async function getJson(url: string) {
  const r = await fetch(url, { credentials: "include" });
  if (!r.ok) throw new Error("Request failed");
  return r.json();
}

async function sendJson(url: string, method: string, body: any) {
  const r = await fetch(url, {
    method,
    headers: { "Content-Type": "application/json" },
    credentials: "include",
    body: JSON.stringify(body),
  });
  const data = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(data?.error || "Request failed");
  return data;
}

function statusColor(status: string) {
  switch (status) {
    case "completed": return "bg-green-100 text-green-700";
    case "syncing": return "bg-blue-100 text-blue-700";
    case "failed": return "bg-red-100 text-red-700";
    default: return "bg-gray-100 text-gray-600";
  }
}

export default function TopScholarAdmin() {
  const { toast } = useToast();
  const queryClient = useQueryClient();

  const { data: config, isLoading: configLoading, isError: configError, error: configErrorObj } = useQuery<TopScholarConfig>({
    queryKey: ["/api/topscholar/config"],
    queryFn: async () => {
      const r = await fetch("/api/topscholar/config", { credentials: "include" });
      if (r.status === 403) throw new Error("FORBIDDEN");
      if (!r.ok) throw new Error("Request failed");
      return r.json();
    },
    retry: false,
  });

  const [uatPlainCpId, setUatPlainCpId] = useState(false);
  const [contentDbUrl, setContentDbUrl] = useState("");
  const [contentDbName, setContentDbName] = useState("");
  const [contentDbIndex, setContentDbIndex] = useState("");
  const [tokenSecret, setTokenSecret] = useState("");
  const [apiBaseUrl, setApiBaseUrl] = useState("");
  const [apiToken, setApiToken] = useState("");
  const [autoSyncEnabled, setAutoSyncEnabled] = useState(false);
  const [cfgSyncMode, setCfgSyncMode] = useState<"sample" | "full">("full");
  const [syncIntervalMinutes, setSyncIntervalMinutes] = useState(1440);

  useEffect(() => {
    if (config) {
      setUatPlainCpId(config.uatPlainCpId);
      setContentDbUrl(config.contentDbUrl || "");
      setContentDbName(config.contentDbName || "");
      setContentDbIndex(config.contentDbIndex || "");
      setApiBaseUrl(config.apiBaseUrl || "");
      setAutoSyncEnabled(config.autoSyncEnabled);
      setCfgSyncMode(config.syncMode || "full");
      setSyncIntervalMinutes(config.syncIntervalMinutes || 1440);
    }
  }, [config]);

  // Derived: is the entered content DB URL a MongoDB connection string?
  const isMongo = /^mongodb(\+srv)?:\/\//i.test(contentDbUrl.trim());

  const saveConfig = useMutation({
    mutationFn: () =>
      sendJson("/api/topscholar/config", "PUT", {
        uatPlainCpId,
        contentDbUrl,
        contentDbName,
        contentDbIndex,
        tokenSecret: tokenSecret || undefined,
        apiBaseUrl,
        apiToken: apiToken || undefined,
        autoSyncEnabled,
        syncMode: cfgSyncMode,
        syncIntervalMinutes,
      }),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["/api/topscholar/config"] });
      setTokenSecret("");
      setApiToken("");
      toast({ title: "Configuration saved" });
    },
    onError: (e: any) => toast({ title: "Error", description: e.message, variant: "destructive" }),
  });

  const [mongoTest, setMongoTest] = useState<{ success: boolean; message: string } | null>(null);
  const testMongo = useMutation({
    mutationFn: () => sendJson("/api/topscholar/test-mongo", "POST", { contentDbUrl, contentDbName }),
    onSuccess: (data) => {
      setMongoTest(data);
      toast({ title: data.success ? "Connection OK" : "Connection failed", description: data.message, variant: data.success ? undefined : "destructive" });
    },
    onError: (e: any) => {
      setMongoTest({ success: false, message: e.message });
      toast({ title: "Connection failed", description: e.message, variant: "destructive" });
    },
  });

  const [apiTest, setApiTest] = useState<{ success: boolean; message: string } | null>(null);
  const testApi = useMutation({
    mutationFn: () => sendJson("/api/topscholar/test-content-bundle", "POST", { apiBaseUrl, apiToken: apiToken || undefined }),
    onSuccess: (data) => {
      setApiTest(data);
      toast({ title: data.success ? "Connection OK" : "Connection failed", description: data.message, variant: data.success ? undefined : "destructive" });
    },
    onError: (e: any) => {
      setApiTest({ success: false, message: e.message });
      toast({ title: "Connection failed", description: e.message, variant: "destructive" });
    },
  });

  // --- Mappings ---
  const { data: mappings } = useQuery<CpMapping[]>({
    queryKey: ["/api/topscholar/mappings"],
    queryFn: () => getJson("/api/topscholar/mappings"),
    enabled: !configError,
  });

  const [mappingFileName, setMappingFileName] = useState("");
  const [parsedRows, setParsedRows] = useState<MappingRowInput[] | null>(null);
  const [parseError, setParseError] = useState<string | null>(null);
  const [preview, setPreview] = useState<CpMapping[] | null>(null);
  const [previewErrors, setPreviewErrors] = useState<string[]>([]);

  const resetMappingUpload = () => {
    setMappingFileName("");
    setParsedRows(null);
    setParseError(null);
    setPreview(null);
    setPreviewErrors([]);
  };

  const downloadMappingTemplate = () => {
    const templateData = [
      { cpId: "647b233f0000000000000000", board: "CBSE", medium: "English", grade: "Grade 9", label: "CBSE · English · Grade 9" },
    ];
    const worksheet = XLSX.utils.json_to_sheet(templateData, { header: ["cpId", "board", "medium", "grade", "label"] });
    worksheet["!cols"] = [{ wch: 28 }, { wch: 12 }, { wch: 12 }, { wch: 12 }, { wch: 30 }];
    const workbook = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(workbook, worksheet, "Mappings");
    XLSX.writeFile(workbook, "cp_mappings_template.xlsx");
  };

  const handleMappingFile = async (file: File | undefined) => {
    if (!file) return;
    setParseError(null);
    setParsedRows(null);
    setPreview(null);
    setPreviewErrors([]);
    setMappingFileName(file.name);

    const lower = file.name.toLowerCase();
    if (!lower.endsWith(".xlsx") && !lower.endsWith(".xls")) {
      setParseError("Please choose an Excel file (.xlsx or .xls).");
      return;
    }

    try {
      const buf = await file.arrayBuffer();
      const workbook = XLSX.read(buf, { type: "array" });
      const sheetName = workbook.SheetNames[0];
      if (!sheetName) {
        setParseError("The spreadsheet has no sheets.");
        return;
      }
      const sheet = workbook.Sheets[sheetName];
      const raw = XLSX.utils.sheet_to_json<Record<string, unknown>>(sheet, { defval: "" });
      if (raw.length === 0) {
        setParseError("The first sheet is empty — add at least one mapping row.");
        return;
      }

      const pick = (row: Record<string, unknown>, keys: string[]): string => {
        const normalized: Record<string, unknown> = {};
        for (const k of Object.keys(row)) normalized[k.trim().toLowerCase()] = row[k];
        for (const key of keys) {
          const v = normalized[key];
          if (v !== undefined && v !== null && String(v).trim() !== "") return String(v).trim();
        }
        return "";
      };

      const rows: MappingRowInput[] = raw.map((r) => ({
        cpId: pick(r, ["cpid", "cp_id", "cp id"]),
        board: pick(r, ["board"]) || null,
        medium: pick(r, ["medium"]) || null,
        grade: pick(r, ["grade"]) || null,
        label: pick(r, ["label"]) || null,
      }));

      if (!rows.some((r) => r.cpId)) {
        setParseError("Couldn't find a 'cpId' column with any values. Download the template for the correct format.");
        return;
      }

      setParsedRows(rows);
    } catch {
      setParseError("Couldn't read that file. Make sure it's a valid Excel spreadsheet.");
    }
  };

  const previewMutation = useMutation({
    mutationFn: () => sendJson("/api/topscholar/mappings/preview", "POST", { rows: parsedRows }),
    onSuccess: (data) => {
      setPreview(data.rows);
      setPreviewErrors(data.errors || []);
    },
    onError: (e: any) => toast({ title: "Error", description: e.message, variant: "destructive" }),
  });

  const applyMutation = useMutation({
    mutationFn: () => sendJson("/api/topscholar/mappings/apply", "POST", { rows: parsedRows }),
    onSuccess: (data) => {
      queryClient.invalidateQueries({ queryKey: ["/api/topscholar/mappings"] });
      resetMappingUpload();
      toast({ title: `Applied ${data.upserted} mapping(s)` });
    },
    onError: (e: any) => toast({ title: "Error", description: e.message, variant: "destructive" }),
  });

  // --- Sync ---
  const { data: syncRows } = useQuery<SyncRow[]>({
    queryKey: ["/api/topscholar/sync"],
    queryFn: () => getJson("/api/topscholar/sync"),
    enabled: !configError,
    refetchInterval: configError ? false : 5000,
  });

  const [syncCpId, setSyncCpId] = useState("");
  const [syncMode, setSyncMode] = useState<"sample" | "full">("sample");
  const [sampleLimit, setSampleLimit] = useState(50);
  const syncMutation = useMutation({
    mutationFn: (cpId: string) =>
      sendJson("/api/topscholar/sync", "POST", { cpId, mode: syncMode, sampleLimit }),
    onSuccess: (data) => {
      queryClient.invalidateQueries({ queryKey: ["/api/topscholar/sync"] });
      if (data.result?.mode === "full") {
        toast({
          title: "Full sync started",
          description: `${data.result?.chunkCount ?? 0} chunks queued to the OpenAI Batch API (${data.result?.batchCount ?? 1} batch). Embeddings will land automatically — watch the status below.`,
        });
      } else {
        toast({ title: "Sample sync complete", description: `${data.result?.chunkCount ?? 0} chunks embedded and stored.` });
      }
    },
    onError: (e: any) => toast({ title: "Sync failed", description: e.message, variant: "destructive" }),
  });

  // --- Plan IDs (master list) + auto-sync ---
  const { data: planIds } = useQuery<PlanIdRow[]>({
    queryKey: ["/api/topscholar/plan-ids"],
    queryFn: () => getJson("/api/topscholar/plan-ids"),
    enabled: !configError,
    refetchInterval: configError ? false : 5000,
  });

  const [planIdsText, setPlanIdsText] = useState("");
  const [planIdsDirty, setPlanIdsDirty] = useState(false);

  useEffect(() => {
    if (planIds && !planIdsDirty) {
      setPlanIdsText(planIds.map((p) => p.planId).join("\n"));
    }
  }, [planIds, planIdsDirty]);

  const savePlanIds = useMutation({
    mutationFn: () => sendJson("/api/topscholar/plan-ids", "PUT", { text: planIdsText }),
    onSuccess: (data) => {
      queryClient.invalidateQueries({ queryKey: ["/api/topscholar/plan-ids"] });
      setPlanIdsDirty(false);
      toast({ title: `Saved ${data.count} Plan ID(s)` });
    },
    onError: (e: any) => toast({ title: "Error", description: e.message, variant: "destructive" }),
  });

  const syncNow = useMutation({
    mutationFn: () => sendJson("/api/topscholar/sync-now", "POST", {}),
    onSuccess: (data) => {
      queryClient.invalidateQueries({ queryKey: ["/api/topscholar/plan-ids"] });
      queryClient.invalidateQueries({ queryKey: ["/api/topscholar/sync"] });
      queryClient.invalidateQueries({ queryKey: ["/api/topscholar/mappings"] });
      const failed = (data.results || []).filter((r: any) => r.status === "failed").length;
      toast({
        title: `Sync started for ${data.planCount} plan(s)`,
        description: failed > 0 ? `${failed} failed — check the status table.` : `Mode: ${data.mode}. Watch the status below.`,
        variant: failed > 0 ? "destructive" : undefined,
      });
    },
    onError: (e: any) => toast({ title: "Sync failed", description: e.message, variant: "destructive" }),
  });

  // --- Students ---
  const { data: students } = useQuery<StudentRow[]>({
    queryKey: ["/api/topscholar/students"],
    queryFn: () => getJson("/api/topscholar/students"),
    enabled: !configError,
  });

  if (configLoading) {
    return (
      <div className="flex items-center justify-center h-64">
        <Loader2 className="w-8 h-8 animate-spin text-gray-400" />
      </div>
    );
  }

  if (configError) {
    const forbidden = (configErrorObj as Error | null)?.message === "FORBIDDEN";
    return (
      <div className="p-6 max-w-2xl mx-auto">
        <Card>
          <CardHeader>
            <CardTitle className="flex items-center gap-2">
              <GraduationCap className="w-5 h-5 text-violet-600" /> Curriculum API
            </CardTitle>
            <CardDescription>
              {forbidden
                ? "Curriculum-mode content ingestion isn't available for this account."
                : "Couldn't load the curriculum configuration."}
            </CardDescription>
          </CardHeader>
          <CardContent className="space-y-4">
            <p className="text-sm text-gray-500">
              {forbidden
                ? "This screen is reserved for the curriculum (TopScholar) workspace. If you believe you should have access, contact your administrator."
                : "There was a problem reaching the server. This is usually temporary — please try again."}
            </p>
            {!forbidden && (
              <Button
                variant="outline"
                onClick={() => queryClient.invalidateQueries({ queryKey: ["/api/topscholar/config"] })}
                className="gap-2"
              >
                <RefreshCw className="w-4 h-4" /> Retry
              </Button>
            )}
          </CardContent>
        </Card>
      </div>
    );
  }

  return (
    <div className="p-6 max-w-4xl mx-auto space-y-6">
      <div className="flex items-center gap-3 mb-2">
        <div className="p-2.5 rounded-xl bg-gradient-to-br from-violet-500 to-purple-600 shadow-lg">
          <GraduationCap className="w-6 h-6 text-white" />
        </div>
        <div>
          <h1 className="text-2xl font-bold text-gray-900">TopScholar Curriculum</h1>
          <p className="text-sm text-gray-500">Curriculum-scoped AI tutor — content packages, sync, and students</p>
        </div>
      </div>

      {/* How it works */}
      <Card className="border-violet-100 bg-gradient-to-br from-violet-50/70 to-white">
        <CardHeader>
          <CardTitle className="flex items-center gap-2 text-base">
            <Workflow className="w-5 h-5 text-violet-600" /> How it all fits together
          </CardTitle>
          <CardDescription>
            Curriculum flows from your source system into a database the chatbot can search, then students get grounded answers.
          </CardDescription>
        </CardHeader>
        <CardContent>
          <div className="flex flex-col gap-2 lg:flex-row lg:items-stretch">
            {[
              { icon: CloudDownload, title: "Content Bundle API", body: "The source your curriculum is pulled from.", tone: "text-sky-700 bg-sky-50 border-sky-200" },
              { icon: RefreshCw, title: "Sync", body: "Fetches, chunks & embeds the content.", tone: "text-amber-700 bg-amber-50 border-amber-200" },
              { icon: Database, title: "Content Database", body: "Where embeddings live — what the chatbot reads from.", tone: "text-emerald-700 bg-emerald-50 border-emerald-200" },
              { icon: MessageSquare, title: "Student chat", body: "AI tutor quotes the matched curriculum.", tone: "text-violet-700 bg-violet-50 border-violet-200" },
            ].map((step, i, arr) => (
              <div key={step.title} className="flex items-center gap-2 lg:flex-1">
                <div className={`flex-1 rounded-lg border p-3 ${step.tone}`}>
                  <div className="flex items-center gap-2 text-sm font-semibold">
                    <step.icon className="w-4 h-4" /> {step.title}
                  </div>
                  <p className="text-xs mt-1 opacity-80">{step.body}</p>
                </div>
                {i < arr.length - 1 && (
                  <ArrowRight className="w-4 h-4 shrink-0 text-gray-300 rotate-90 lg:rotate-0" />
                )}
              </div>
            ))}
          </div>
        </CardContent>
      </Card>

      {/* AI Tutor status */}
      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2">
            <Power className="w-5 h-5 text-violet-600" /> AI Tutor Status
          </CardTitle>
          <CardDescription>
            The curriculum tutor is always on for this account — the chatbot answers students using your synced curriculum.
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-5">
          <div className="flex items-center gap-2 rounded-lg border border-emerald-200 bg-emerald-50/60 p-3 text-sm text-emerald-800">
            <Power className="w-4 h-4 shrink-0" />
            <span>Curriculum tutor is <strong>always on</strong> for this account.</span>
          </div>
          <div className="flex items-center justify-between rounded-lg border border-dashed border-gray-200 bg-gray-50/60 p-3">
            <div>
              <Label className="text-sm font-medium flex items-center gap-2">
                Testing mode: accept plain cp_id <Badge variant="secondary" className="bg-amber-100 text-amber-700">Testing only</Badge>
              </Label>
              <p className="text-xs text-gray-400">Allows binding a curriculum via URL without a signed launch token. Leave off in production.</p>
            </div>
            <Switch checked={uatPlainCpId} onCheckedChange={setUatPlainCpId} />
          </div>
          <Button onClick={() => saveConfig.mutate()} disabled={saveConfig.isPending} className="gap-2 bg-gradient-to-r from-violet-600 to-purple-600">
            {saveConfig.isPending && <Loader2 className="w-4 h-4 animate-spin" />} Save changes
          </Button>
        </CardContent>
      </Card>

      {/* Content Database — what the chatbot reads from */}
      <Card className="border-emerald-200">
        <CardHeader>
          <CardTitle className="flex items-center gap-2">
            <Database className="w-5 h-5 text-emerald-600" /> Content Database
            <Badge variant="secondary" className="bg-emerald-100 text-emerald-700">What the chatbot reads</Badge>
          </CardTitle>
          <CardDescription>
            This is the database the chatbot <strong>reads from</strong> to find and quote curriculum content while it answers students. Synced curriculum is stored here as searchable embeddings. Leave the URL blank to use the built-in local store.
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-5">
          <div className="space-y-2">
            <Label className="text-sm font-medium">Content DB URL</Label>
            <Input value={contentDbUrl} onChange={(e) => setContentDbUrl(e.target.value)} placeholder="(blank = built-in local store) · postgres://… · mongodb+srv://…" />
            <p className="text-xs text-gray-400">
              {contentDbUrl.trim() === ""
                ? "Blank uses the built-in local pgvector store — fine for testing."
                : isMongo
                  ? "Detected MongoDB Atlas — embeddings stored in the topscholar_embeddings collection via $vectorSearch."
                  : "Detected PostgreSQL/pgvector store."}
            </p>
          </div>
          {isMongo && (
            <div className="rounded-lg border border-emerald-200 bg-emerald-50/50 p-4 space-y-4">
              <div className="flex items-center gap-2 text-sm font-medium text-emerald-800">
                <span>MongoDB Atlas settings</span>
                <Badge variant="secondary" className="bg-emerald-100 text-emerald-700">Vector Search</Badge>
              </div>
              <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                <div className="space-y-2">
                  <Label className="text-sm font-medium">Database name</Label>
                  <Input value={contentDbName} onChange={(e) => setContentDbName(e.target.value)} placeholder="e.g. topscholar (or leave blank to use the DB in the URL)" />
                </div>
                <div className="space-y-2">
                  <Label className="text-sm font-medium">Vector Search index name</Label>
                  <Input value={contentDbIndex} onChange={(e) => setContentDbIndex(e.target.value)} placeholder="e.g. topscholar_vector_index" />
                </div>
              </div>
              <p className="text-xs text-emerald-700/80">
                Collection is fixed to <code>topscholar_embeddings</code>. Create an Atlas Vector Search index on the <code>embedding</code> field
                (1536 dims, cosine) with filters on <code>business_account_id</code>, <code>cp_id</code>, and <code>content_type</code>.
              </p>
              <div className="flex items-center gap-3">
                <Button type="button" variant="outline" size="sm" onClick={() => testMongo.mutate()} disabled={!contentDbUrl.trim() || testMongo.isPending} className="gap-2">
                  {testMongo.isPending && <Loader2 className="w-4 h-4 animate-spin" />} Test Connection
                </Button>
                {mongoTest && (
                  <span className={`text-xs ${mongoTest.success ? "text-emerald-700" : "text-red-600"}`}>
                    {mongoTest.success ? "✓ " : "✗ "}{mongoTest.message}
                  </span>
                )}
              </div>
            </div>
          )}
          <Button onClick={() => saveConfig.mutate()} disabled={saveConfig.isPending} className="gap-2 bg-gradient-to-r from-violet-600 to-purple-600">
            {saveConfig.isPending && <Loader2 className="w-4 h-4 animate-spin" />} Save changes
          </Button>
        </CardContent>
      </Card>

      {/* Content Bundle API — the ingestion source */}
      <Card className="border-sky-200">
        <CardHeader>
          <CardTitle className="flex items-center gap-2">
            <CloudDownload className="w-5 h-5 text-sky-600" /> Content Bundle API
            <Badge variant="secondary" className="bg-sky-100 text-sky-700">Source</Badge>
          </CardTitle>
          <CardDescription>
            The external service your curriculum is <strong>pulled from</strong> during a sync. Content fetched here is chunked, embedded, and saved into the Content Database above — the chatbot never reads this API directly. Leave the URL blank to use built-in sample fixtures.
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-5">
          <div className="space-y-2">
            <Label className="text-sm font-medium">API Base URL</Label>
            <Input value={apiBaseUrl} onChange={(e) => setApiBaseUrl(e.target.value)} placeholder="https://cms-uat.toppscholars.com (blank = sample fixtures)" />
            <p className="text-xs text-gray-400">Origin only — the connector appends <code>/dev-plan-and-promo/api/Plan/content-bundle</code>.</p>
            {apiBaseUrl.trim() === "" && (
              <p className="text-xs text-amber-600">No URL set — syncs will use built-in sample fixtures instead of live curriculum.</p>
            )}
          </div>
          <div className="space-y-2">
            <Label className="text-sm font-medium">API Token (optional) {config?.hasApiToken && <Badge variant="secondary">set</Badge>}</Label>
            <Input type="password" value={apiToken} onChange={(e) => setApiToken(e.target.value)} placeholder={config?.hasApiToken ? "•••••• (leave blank to keep)" : "Bearer token — UAT has no auth"} />
          </div>
          <div className="flex items-center gap-3">
            <Button type="button" variant="outline" size="sm" onClick={() => testApi.mutate()} disabled={!apiBaseUrl.trim() || testApi.isPending} className="gap-2">
              {testApi.isPending && <Loader2 className="w-4 h-4 animate-spin" />} Test Connection
            </Button>
            {apiTest && (
              <span className={`text-xs ${apiTest.success ? "text-emerald-700" : "text-red-600"}`}>
                {apiTest.success ? "✓ " : "✗ "}{apiTest.message}
              </span>
            )}
          </div>
          <Button onClick={() => saveConfig.mutate()} disabled={saveConfig.isPending} className="gap-2 bg-gradient-to-r from-violet-600 to-purple-600">
            {saveConfig.isPending && <Loader2 className="w-4 h-4 animate-spin" />} Save changes
          </Button>
        </CardContent>
      </Card>

      {/* Sync schedule */}
      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2">
            <Clock className="w-5 h-5 text-violet-600" /> Sync Schedule
          </CardTitle>
          <CardDescription>
            Controls automatic re-ingestion of your saved Plan IDs, and whether "Sync now" / auto-sync runs a quick sample or the full content batch.
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-5">
          <div className="flex items-center justify-between">
            <div>
              <Label className="text-sm font-medium">Scheduled auto-sync</Label>
              <p className="text-xs text-gray-400">Periodically re-ingest the saved Plan ID list on the interval below</p>
            </div>
            <Switch checked={autoSyncEnabled} onCheckedChange={setAutoSyncEnabled} />
          </div>
          <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
            <div className="space-y-2">
              <Label className="text-sm font-medium">Sync mode (Sync now / auto-sync)</Label>
              <select
                value={cfgSyncMode}
                onChange={(e) => setCfgSyncMode(e.target.value as "sample" | "full")}
                className="w-full h-9 rounded-md border border-input bg-background px-3 text-sm"
              >
                <option value="full">Full (Batch API, all content)</option>
                <option value="sample">Sample (instant, first N chunks)</option>
              </select>
            </div>
            <div className="space-y-2">
              <Label className="text-sm font-medium">Interval (minutes)</Label>
              <Input
                type="number"
                min={5}
                value={syncIntervalMinutes}
                onChange={(e) => setSyncIntervalMinutes(Math.max(5, Number(e.target.value) || 5))}
              />
              <p className="text-xs text-gray-400">Minimum 5 minutes. 1440 = daily.</p>
            </div>
          </div>
          <Button onClick={() => saveConfig.mutate()} disabled={saveConfig.isPending} className="gap-2 bg-gradient-to-r from-violet-600 to-purple-600">
            {saveConfig.isPending && <Loader2 className="w-4 h-4 animate-spin" />} Save changes
          </Button>
        </CardContent>
      </Card>

      {/* Launch security */}
      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2">
            <KeyRound className="w-5 h-5 text-violet-600" /> Launch Security
          </CardTitle>
          <CardDescription>
            The shared secret used to verify signed launch tokens from TopScholar, so only authorised student sessions can bind to a curriculum.
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-5">
          <div className="space-y-2">
            <Label className="text-sm font-medium">Launch Token Secret {config?.hasTokenSecret && <Badge variant="secondary">set</Badge>}</Label>
            <Input type="password" value={tokenSecret} onChange={(e) => setTokenSecret(e.target.value)} placeholder={config?.hasTokenSecret ? "•••••• (leave blank to keep)" : "Enter secret"} />
            <p className="text-xs text-gray-400">Leave blank to keep the existing secret. Saving a new value replaces it.</p>
          </div>
          <Button onClick={() => saveConfig.mutate()} disabled={saveConfig.isPending} className="gap-2 bg-gradient-to-r from-violet-600 to-purple-600">
            {saveConfig.isPending && <Loader2 className="w-4 h-4 animate-spin" />} Save changes
          </Button>
        </CardContent>
      </Card>

      {/* Plan IDs master list */}
      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2">
            <BookOpen className="w-5 h-5 text-violet-600" /> Plan IDs
          </CardTitle>
          <CardDescription>
            The master list of Toppscholars Plan IDs to ingest. One per line. "Sync now" fetches the Content Bundle API for every saved Plan ID; auto-sync runs them on the configured schedule.
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          <Textarea
            value={planIdsText}
            onChange={(e) => { setPlanIdsText(e.target.value); setPlanIdsDirty(true); }}
            rows={5}
            placeholder={"one Plan ID per line\n6712ab...\n6713cd..."}
            className="font-mono text-xs"
          />
          <div className="flex gap-3">
            <Button onClick={() => savePlanIds.mutate()} disabled={savePlanIds.isPending || !planIdsDirty} className="bg-violet-600 gap-2">
              {savePlanIds.isPending && <Loader2 className="w-4 h-4 animate-spin" />} Save List
            </Button>
            <Button
              variant="outline"
              onClick={() => syncNow.mutate()}
              disabled={syncNow.isPending || !planIds || planIds.length === 0}
              className="gap-2"
            >
              {syncNow.isPending ? <Loader2 className="w-4 h-4 animate-spin" /> : <RefreshCw className="w-4 h-4" />} Sync now ({cfgSyncMode})
            </Button>
          </div>

          {planIds && planIds.length > 0 && (
            <div className="border rounded-lg overflow-hidden">
              <table className="w-full text-xs">
                <thead className="bg-gray-50 text-gray-500">
                  <tr>
                    <th className="text-left p-2">Plan ID</th>
                    <th className="text-left p-2">Status</th>
                    <th className="text-left p-2">Resolved cp</th>
                    <th className="text-left p-2">Last synced</th>
                  </tr>
                </thead>
                <tbody>
                  {planIds.map((p) => (
                    <tr key={p.id} className="border-t">
                      <td className="p-2 font-mono">{p.planId}</td>
                      <td className="p-2">
                        <span className={`px-2 py-0.5 rounded-full ${statusColor(p.lastStatus)}`}>{p.lastStatus}</span>
                        {p.lastError && <span className="block text-red-500 mt-1">{p.lastError}</span>}
                      </td>
                      <td className="p-2">
                        {p.lastCpName || p.lastCpId
                          ? <span>{p.lastCpName || ""}{p.lastCpId ? <span className="text-gray-400 font-mono"> {p.lastCpId}</span> : null}</span>
                          : <span className="text-gray-400">—</span>}
                      </td>
                      <td className="p-2">{p.lastSyncedAt ? new Date(p.lastSyncedAt).toLocaleString() : "—"}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </CardContent>
      </Card>

      {/* cp_id mappings */}
      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2">
            <Upload className="w-5 h-5 text-violet-600" /> Content Package Mappings
          </CardTitle>
          <CardDescription>
            Map each cp_id to its board / medium / grade. Upload an Excel file (<code>.xlsx</code>) with columns: <code>cpId, board, medium, grade, label</code>.
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          <div className="flex flex-wrap items-center gap-3">
            <Button variant="outline" size="sm" onClick={downloadMappingTemplate} className="gap-1">
              <Download className="w-4 h-4" /> Download template
            </Button>
          </div>

          {!parsedRows && !parseError && (
            <label className="flex flex-col items-center justify-center gap-2 border-2 border-dashed border-gray-200 rounded-lg p-6 text-center cursor-pointer hover:border-violet-300 hover:bg-violet-50/40 transition-colors">
              <FileSpreadsheet className="w-8 h-8 text-violet-500" />
              <span className="text-sm font-medium text-gray-700">Click to choose an Excel file</span>
              <span className="text-xs text-gray-400">.xlsx or .xls — first sheet is used</span>
              <input
                type="file"
                accept=".xlsx,.xls"
                className="hidden"
                onChange={(e) => handleMappingFile(e.target.files?.[0])}
              />
            </label>
          )}

          {(parsedRows || parseError) && (
            <div className="flex items-center justify-between gap-3 border rounded-lg p-3 bg-gray-50">
              <div className="flex items-center gap-2 min-w-0">
                <FileSpreadsheet className="w-4 h-4 text-violet-600 shrink-0" />
                <span className="text-sm text-gray-700 truncate">{mappingFileName}</span>
                {parsedRows && <Badge variant="secondary" className="bg-violet-100 text-violet-700 shrink-0">{parsedRows.length} row(s)</Badge>}
              </div>
              <Button variant="ghost" size="sm" className="h-7 gap-1 shrink-0" onClick={resetMappingUpload}>
                <X className="w-3 h-3" /> Remove
              </Button>
            </div>
          )}

          {parseError && (
            <div className="text-xs text-red-700 bg-red-50 rounded p-2">⚠ {parseError}</div>
          )}

          {parsedRows && (
            <div className="flex gap-3">
              <Button variant="outline" onClick={() => previewMutation.mutate()} disabled={previewMutation.isPending}>
                {previewMutation.isPending && <Loader2 className="w-4 h-4 animate-spin mr-1" />} Preview
              </Button>
              <Button onClick={() => applyMutation.mutate()} disabled={applyMutation.isPending} className="bg-violet-600">
                {applyMutation.isPending && <Loader2 className="w-4 h-4 animate-spin mr-1" />} Apply
              </Button>
            </div>
          )}

          {previewErrors.length > 0 && (
            <div className="text-xs text-amber-700 bg-amber-50 rounded p-2 space-y-1">
              {previewErrors.map((e, i) => <div key={i}>⚠ {e}</div>)}
            </div>
          )}
          {preview && (
            <div className="border rounded-lg overflow-hidden">
              <table className="w-full text-xs">
                <thead className="bg-gray-50 text-gray-500">
                  <tr><th className="text-left p-2">cp_id</th><th className="text-left p-2">Board</th><th className="text-left p-2">Medium</th><th className="text-left p-2">Grade</th><th className="text-left p-2">Label</th></tr>
                </thead>
                <tbody>
                  {preview.map((r) => (
                    <tr key={r.cpId} className="border-t">
                      <td className="p-2 font-mono">{r.cpId}</td><td className="p-2">{r.board}</td><td className="p-2">{r.medium}</td><td className="p-2">{r.grade}</td><td className="p-2">{r.label}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}

          {mappings && mappings.length > 0 && (
            <div>
              <h4 className="text-sm font-medium text-gray-700 mb-2 mt-4">Existing mappings ({mappings.length})</h4>
              <div className="border rounded-lg overflow-hidden">
                <table className="w-full text-xs">
                  <thead className="bg-gray-50 text-gray-500">
                    <tr><th className="text-left p-2">cp_id</th><th className="text-left p-2">Label</th><th className="text-left p-2"></th></tr>
                  </thead>
                  <tbody>
                    {mappings.map((m) => (
                      <tr key={m.id} className="border-t">
                        <td className="p-2 font-mono">{m.cpId}</td>
                        <td className="p-2">{m.label || [m.board, m.medium, m.grade].filter(Boolean).join(" · ")}</td>
                        <td className="p-2 text-right">
                          <Button size="sm" variant="ghost" className="h-7 gap-1" onClick={() => { setSyncCpId(m.cpId); syncMutation.mutate(m.cpId); }} disabled={syncMutation.isPending}>
                            <RefreshCw className="w-3 h-3" /> Sync
                          </Button>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          )}
        </CardContent>
      </Card>

      {/* Sync */}
      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2">
            <BookOpen className="w-5 h-5 text-violet-600" /> Content Sync
          </CardTitle>
          <CardDescription>Ingest, chunk, and embed a content package by cp_id. Re-running replaces existing chunks.</CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          {/* Mode selector */}
          <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
            <button
              type="button"
              onClick={() => setSyncMode("sample")}
              className={`text-left rounded-lg border p-3 transition ${syncMode === "sample" ? "border-violet-500 bg-violet-50 ring-1 ring-violet-300" : "border-gray-200 hover:border-gray-300"}`}
            >
              <div className="flex items-center gap-2 text-sm font-medium text-gray-800">
                <span className={`w-3 h-3 rounded-full ${syncMode === "sample" ? "bg-violet-600" : "bg-gray-300"}`} />
                Sample sync
              </div>
              <p className="text-xs text-gray-500 mt-1">First few chunks · regular API · instant. Use this to test the pipeline end-to-end.</p>
              {syncMode === "sample" && (
                <div className="flex items-center gap-2 mt-2" onClick={(e) => e.stopPropagation()}>
                  <Label className="text-xs text-gray-500">Chunks</Label>
                  <Input
                    type="number"
                    min={1}
                    max={500}
                    value={sampleLimit}
                    onChange={(e) => setSampleLimit(Math.max(1, Math.min(500, Number(e.target.value) || 1)))}
                    className="h-8 w-24"
                  />
                </div>
              )}
            </button>
            <button
              type="button"
              onClick={() => setSyncMode("full")}
              className={`text-left rounded-lg border p-3 transition ${syncMode === "full" ? "border-violet-500 bg-violet-50 ring-1 ring-violet-300" : "border-gray-200 hover:border-gray-300"}`}
            >
              <div className="flex items-center gap-2 text-sm font-medium text-gray-800">
                <span className={`w-3 h-3 rounded-full ${syncMode === "full" ? "bg-violet-600" : "bg-gray-300"}`} />
                Full sync
              </div>
              <p className="text-xs text-gray-500 mt-1">All content · OpenAI Batch API (~50% cheaper, up to 24h) · runs in the background. Use for production.</p>
            </button>
          </div>

          <div className="flex gap-3">
            <Input value={syncCpId} onChange={(e) => setSyncCpId(e.target.value)} placeholder="cp_id to sync" className="font-mono" />
            <Button onClick={() => syncMutation.mutate(syncCpId.trim())} disabled={!syncCpId.trim() || syncMutation.isPending} className="bg-violet-600 gap-2">
              {syncMutation.isPending ? <Loader2 className="w-4 h-4 animate-spin" /> : <RefreshCw className="w-4 h-4" />} {syncMode === "sample" ? "Run Sample Sync" : "Start Full Sync"}
            </Button>
          </div>
          {syncRows && syncRows.length > 0 && (
            <div className="border rounded-lg overflow-hidden">
              <table className="w-full text-xs">
                <thead className="bg-gray-50 text-gray-500">
                  <tr><th className="text-left p-2">cp_id</th><th className="text-left p-2">Status</th><th className="text-left p-2">Mode / Store</th><th className="text-left p-2">Chunks</th><th className="text-left p-2">Last synced</th></tr>
                </thead>
                <tbody>
                  {syncRows.map((s) => {
                    const inProgress = s.status === "syncing" && s.totalCount > 0;
                    const pct = inProgress ? Math.round((s.processedCount / s.totalCount) * 100) : 0;
                    return (
                      <tr key={s.cpId} className="border-t">
                        <td className="p-2 font-mono">{s.cpId}</td>
                        <td className="p-2">
                          <span className={`px-2 py-0.5 rounded-full ${statusColor(s.status)}`}>{s.status}</span>
                          {inProgress && (
                            <span className="block text-gray-500 mt-1">{s.processedCount}/{s.totalCount} ({pct}%)</span>
                          )}
                          {s.lastError && <span className="block text-red-500 mt-1">{s.lastError}</span>}
                        </td>
                        <td className="p-2">
                          <span className="text-gray-600">{s.syncMode || "—"}</span>
                          <span className="text-gray-400"> / {s.storeType || "pgvector"}</span>
                        </td>
                        <td className="p-2">{s.chunkCount} <span className="text-gray-400">({s.noteCount}n/{s.transcriptCount}t/{s.questionCount}q)</span></td>
                        <td className="p-2">{s.lastSyncedAt ? new Date(s.lastSyncedAt).toLocaleString() : "—"}</td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </CardContent>
      </Card>

      {/* Students */}
      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2">
            <Users className="w-5 h-5 text-violet-600" /> Students
          </CardTitle>
          <CardDescription>Conversations bound to a curriculum, with the resolved board / medium / grade.</CardDescription>
        </CardHeader>
        <CardContent>
          {students && students.length > 0 ? (
            <div className="border rounded-lg overflow-hidden">
              <table className="w-full text-xs">
                <thead className="bg-gray-50 text-gray-500">
                  <tr><th className="text-left p-2">Student</th><th className="text-left p-2">Curriculum</th><th className="text-left p-2">cp_id</th><th className="text-left p-2">Last active</th></tr>
                </thead>
                <tbody>
                  {students.map((s) => (
                    <tr key={s.conversationId} className="border-t">
                      <td className="p-2">{s.studentName || <span className="text-gray-400">Anonymous</span>}</td>
                      <td className="p-2">{s.curriculumLabel || <span className="text-gray-400">—</span>}</td>
                      <td className="p-2 font-mono">{s.cpId}</td>
                      <td className="p-2">{new Date(s.updatedAt).toLocaleString()}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : (
            <p className="text-sm text-gray-400">No curriculum-bound conversations yet.</p>
          )}
        </CardContent>
      </Card>
    </div>
  );
}
