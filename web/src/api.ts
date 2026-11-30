import type {
  ApiErrorPayload,
  AppConfig,
  AppliedFileRecord,
  HealthStatus,
  InboxItem,
  InstantSearchResponse,
  NotePreview,
  QueryHistoryEntry,
  QueryResult,
  StreamProgressEvent,
} from "./types";

export class ApiClientError extends Error {
  readonly code: string;
  readonly status: number;
  readonly details?: string;
  readonly conflicts?: Array<{ path: string; reason: string }>;

  constructor(
    status: number,
    code: string,
    message: string,
    details?: string,
    conflicts?: Array<{ path: string; reason: string }>
  ) {
    super(message);
    this.status = status;
    this.code = code;
    this.details = details;
    this.conflicts = conflicts;
  }
}

async function requestJson<T>(url: string, init?: RequestInit): Promise<T> {
  let response: Response;
  try {
    response = await fetch(url, {
      ...init,
      headers: {
        "Content-Type": "application/json",
        ...(init?.headers ?? {}),
      },
    });
  } catch (err) {
    throw new ApiClientError(
      0,
      "NETWORK_ERROR",
      "無法連線到本機後端伺服器，請確認服務正在執行。",
      err instanceof Error ? err.message : String(err)
    );
  }

  let body: unknown = null;
  try {
    body = await response.json();
  } catch {
    body = null;
  }

  if (!response.ok) {
    const errPayload = body as Partial<ApiErrorPayload> | null;
    const code = errPayload?.error?.code ?? `HTTP_${response.status}`;
    const message =
      errPayload?.error?.message ?? `請求失敗（狀態碼 ${response.status}），請重試。`;
    const details = errPayload?.error?.details;
    const conflicts = errPayload?.error?.conflicts;
    throw new ApiClientError(response.status, code, message, details, conflicts);
  }

  return body as T;
}

export interface SseStreamHandlers<TResult> {
  signal?: AbortSignal;
  onStarted?: (runId: string) => void;
  onProgress?: (event: StreamProgressEvent) => void;
  onResult: (result: TResult) => void;
  onError: (err: { code: string; message: string; details?: string }) => void;
  onCancelled: (message: string) => void;
}

async function streamPostSse<TResult>(
  url: string,
  payload: unknown,
  handlers: SseStreamHandlers<TResult>
): Promise<void> {
  let terminalHandled = false;
  const finishOnce = (fn: () => void) => {
    if (terminalHandled) return;
    terminalHandled = true;
    fn();
  };

  let response: Response;
  try {
    response = await fetch(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "text/event-stream",
      },
      body: JSON.stringify(payload),
      signal: handlers.signal,
    });
  } catch (err) {
    if (handlers.signal?.aborted) {
      finishOnce(() => handlers.onCancelled("已取消執行。"));
      return;
    }
    finishOnce(() =>
      handlers.onError({
        code: "NETWORK_ERROR",
        message: "無法連線到本機後端伺服器，請確認服務正在執行。",
        details: err instanceof Error ? err.message : String(err),
      })
    );
    return;
  }

  if (!response.ok) {
    let body: Partial<ApiErrorPayload> | null = null;
    try {
      body = (await response.json()) as Partial<ApiErrorPayload>;
    } catch {
      body = null;
    }
    finishOnce(() =>
      handlers.onError({
        code: body?.error?.code ?? `HTTP_${response.status}`,
        message:
          body?.error?.message ?? `請求失敗（狀態碼 ${response.status}），請重試。`,
        details: body?.error?.details,
      })
    );
    return;
  }

  if (!response.body) {
    finishOnce(() =>
      handlers.onError({
        code: "STREAM_ERROR",
        message: "瀏覽器不支援串流回應讀取。",
      })
    );
    return;
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder("utf-8");
  let buffer = "";

  const dispatchFrame = (rawFrame: string) => {
    const lines = rawFrame.split(/\r?\n/);
    let eventName = "message";
    const dataLines: string[] = [];

    for (const line of lines) {
      if (line.startsWith("event:")) {
        eventName = line.slice(6).trim();
      } else if (line.startsWith("data:")) {
        dataLines.push(line.slice(5).trimStart());
      }
    }

    if (dataLines.length === 0) return;
    const rawData = dataLines.join("\n");
    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(rawData) as Record<string, unknown>;
    } catch {
      return;
    }

    if (eventName === "started") {
      if (typeof parsed.runId === "string") {
        handlers.onStarted?.(parsed.runId);
      }
    } else if (eventName === "progress") {
      if (!terminalHandled) {
        handlers.onProgress?.(parsed as unknown as StreamProgressEvent);
      }
    } else if (eventName === "result") {
      finishOnce(() => handlers.onResult(parsed as unknown as TResult));
    } else if (eventName === "cancelled") {
      const msg =
        typeof parsed.message === "string" ? parsed.message : "已取消執行。";
      finishOnce(() => handlers.onCancelled(msg));
    } else if (eventName === "error") {
      finishOnce(() =>
        handlers.onError({
          code: typeof parsed.code === "string" ? parsed.code : "STREAM_ERROR",
          message:
            typeof parsed.message === "string"
              ? parsed.message
              : "執行發生錯誤，請重試。",
          details: typeof parsed.details === "string" ? parsed.details : undefined,
        })
      );
    }
  };

  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let sep = buffer.indexOf("\n\n");
      while (sep !== -1) {
        const frame = buffer.slice(0, sep);
        buffer = buffer.slice(sep + 2);
        if (frame.trim()) dispatchFrame(frame);
        sep = buffer.indexOf("\n\n");
      }
    }
    if (buffer.trim()) {
      dispatchFrame(buffer);
    }
  } catch (err) {
    if (handlers.signal?.aborted) {
      finishOnce(() => handlers.onCancelled("已取消執行。"));
      return;
    }
    finishOnce(() =>
      handlers.onError({
        code: "STREAM_DISCONNECTED",
        message: "串流連線中斷，請確認伺服器狀態後重試。",
        details: err instanceof Error ? err.message : String(err),
      })
    );
    return;
  } finally {
    try {
      reader.releaseLock();
    } catch {
      // ignore
    }
  }

  if (!terminalHandled) {
    if (handlers.signal?.aborted) {
      finishOnce(() => handlers.onCancelled("已取消執行。"));
    } else {
      finishOnce(() =>
        handlers.onError({
          code: "STREAM_ENDED",
          message: "伺服器串流提前結束且未收到最終結果，請重試。",
        })
      );
    }
  }
}

// === Commit 01 ===

export function fetchHealth(): Promise<HealthStatus> {
  return requestJson<HealthStatus>("/api/health");
}

export function fetchConfig(): Promise<AppConfig> {
  return requestJson<AppConfig>("/api/config");
}

export function updateConfig(payload: Partial<AppConfig>): Promise<AppConfig> {
  return requestJson<AppConfig>("/api/config", {
    method: "PUT",
    body: JSON.stringify(payload),
  });
}

export function runInstantSearch(q: string): Promise<InstantSearchResponse> {
  const params = new URLSearchParams({ q });
  return requestJson<InstantSearchResponse>(`/api/search/instant?${params.toString()}`);
}

export function fetchNotePreview(relPath: string, highlightQuery?: string): Promise<NotePreview> {
  const params = new URLSearchParams({ path: relPath });
  if (highlightQuery?.trim()) {
    params.set("q", highlightQuery.trim());
  }
  return requestJson<NotePreview>(`/api/note?${params.toString()}`);
}

export function runWikiQuery(question: string): Promise<QueryResult> {
  return requestJson<QueryResult>("/api/query", {
    method: "POST",
    body: JSON.stringify({ question }),
  });
}

// === Commit 02 ===

export function fetchInboxItems(): Promise<{ items: InboxItem[] }> {
  return requestJson<{ items: InboxItem[] }>("/api/inbox");
}

export function createInboxItem(payload: {
  title?: string;
  content: string;
  sourceUrl?: string;
}): Promise<InboxItem> {
  return requestJson<InboxItem>("/api/inbox", {
    method: "POST",
    body: JSON.stringify(payload),
  });
}

export function deleteInboxItem(id: string): Promise<{ deleted: boolean; id: string }> {
  return requestJson<{ deleted: boolean; id: string }>(
    `/api/inbox/${encodeURIComponent(id)}`,
    { method: "DELETE" }
  );
}

export function analyzeInboxItem(
  id: string,
  extraInstruction?: string
): Promise<InboxItem> {
  return requestJson<InboxItem>(`/api/inbox/${encodeURIComponent(id)}/analyze`, {
    method: "POST",
    body: JSON.stringify({
      ...(extraInstruction?.trim() ? { extraInstruction: extraInstruction.trim() } : {}),
    }),
  });
}

export function applyInboxItem(
  id: string,
  payload: {
    selectedProposalIds: string[];
    editedContents: Record<string, string>;
  }
): Promise<{
  item: InboxItem;
  backupId: string;
  appliedFiles: AppliedFileRecord[];
}> {
  return requestJson<{
    item: InboxItem;
    backupId: string;
    appliedFiles: AppliedFileRecord[];
  }>(`/api/inbox/${encodeURIComponent(id)}/apply`, {
    method: "POST",
    body: JSON.stringify(payload),
  });
}

export function skipInboxItem(id: string): Promise<InboxItem> {
  return requestJson<InboxItem>(`/api/inbox/${encodeURIComponent(id)}/skip`, {
    method: "POST",
  });
}

export function restoreBackup(backupId: string): Promise<{
  backupId: string;
  inboxId: string;
  restoredAt: string;
  restoredFiles: Array<{ path: string; action: "restored" | "deleted_created" }>;
  item: InboxItem | null;
}> {
  return requestJson(`/api/backups/${encodeURIComponent(backupId)}/restore`, {
    method: "POST",
  });
}

// === Commit 03: SSE Streaming, Cancel & Query History ===

export function streamWikiQuery(
  question: string,
  handlers: SseStreamHandlers<QueryResult>
): Promise<void> {
  return streamPostSse<QueryResult>("/api/query", { question }, handlers);
}

export function streamAnalyzeInboxItem(
  id: string,
  extraInstruction: string | undefined,
  handlers: SseStreamHandlers<InboxItem>
): Promise<void> {
  return streamPostSse<InboxItem>(
    `/api/inbox/${encodeURIComponent(id)}/analyze`,
    {
      ...(extraInstruction?.trim() ? { extraInstruction: extraInstruction.trim() } : {}),
    },
    handlers
  );
}

export function cancelRun(runId: string): Promise<{ cancelled: boolean; runId: string }> {
  return requestJson<{ cancelled: boolean; runId: string }>(
    `/api/runs/${encodeURIComponent(runId)}/cancel`,
    { method: "POST" }
  );
}

export function fetchQueryHistory(): Promise<{ items: QueryHistoryEntry[] }> {
  return requestJson<{ items: QueryHistoryEntry[] }>("/api/queries");
}

export function deleteQueryHistoryItem(
  id: string
): Promise<{ deleted: boolean; id: string }> {
  return requestJson<{ deleted: boolean; id: string }>(
    `/api/queries/${encodeURIComponent(id)}`,
    { method: "DELETE" }
  );
}
