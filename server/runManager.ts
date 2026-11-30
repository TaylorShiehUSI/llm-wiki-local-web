import crypto from "node:crypto";

export type RunKind = "query" | "inbox_analyze";
export type TerminalState = "result" | "error" | "cancelled";

export class ManagedRun {
  readonly runId: string;
  readonly kind: RunKind;
  readonly abortController: AbortController;
  private _terminalState: TerminalState | null = null;
  private _cancelReason: string | null = null;
  private _onCancelCallbacks: Array<(reason: string) => void> = [];

  constructor(kind: RunKind, runId?: string) {
    this.kind = kind;
    this.runId = runId ?? `run_${Date.now().toString(36)}_${crypto.randomBytes(3).toString("hex")}`;
    this.abortController = new AbortController();
  }

  get terminalState(): TerminalState | null {
    return this._terminalState;
  }

  get cancelReason(): string | null {
    return this._cancelReason;
  }

  isTerminal(): boolean {
    return this._terminalState !== null;
  }

  onCancel(cb: (reason: string) => void): void {
    if (this._terminalState === "cancelled") {
      cb(this._cancelReason ?? "已取消");
      return;
    }
    this._onCancelCallbacks.push(cb);
  }

  /**
   * Atomically locks the single terminal state for this run.
   * Returns true ONLY for the first transition; all subsequent attempts return false.
   */
  tryCommitTerminal(state: TerminalState, reason?: string): boolean {
    if (this._terminalState !== null) {
      return false;
    }
    this._terminalState = state;
    if (state === "cancelled") {
      this._cancelReason = reason ?? "使用者已取消執行。";
      if (!this.abortController.signal.aborted) {
        this.abortController.abort(new Error(this._cancelReason));
      }
      for (const cb of this._onCancelCallbacks) {
        try {
          cb(this._cancelReason);
        } catch {
          // ignore callback errors
        }
      }
    }
    this._onCancelCallbacks = [];
    return true;
  }
}

export class RunManager {
  private readonly activeRuns = new Map<string, ManagedRun>();
  private readonly completedStates = new Map<string, TerminalState>();

  createRun(kind: RunKind, runId?: string): ManagedRun {
    const run = new ManagedRun(kind, runId);
    this.activeRuns.set(run.runId, run);
    return run;
  }

  getRun(runId: string): ManagedRun | undefined {
    return this.activeRuns.get(runId);
  }

  finishRun(run: ManagedRun): void {
    this.activeRuns.delete(run.runId);
    if (run.terminalState) {
      this.completedStates.set(run.runId, run.terminalState);
      if (this.completedStates.size > 500) {
        const oldest = this.completedStates.keys().next().value;
        if (oldest) this.completedStates.delete(oldest);
      }
    }
  }

  cancelRun(
    runId: string,
    reason = "使用者手動取消執行。"
  ): { status: "cancelled" | "already_finished" | "not_found"; terminalState?: TerminalState } {
    const active = this.activeRuns.get(runId);
    if (active) {
      const won = active.tryCommitTerminal("cancelled", reason);
      if (won) {
        return { status: "cancelled", terminalState: "cancelled" };
      }
      return {
        status: "already_finished",
        terminalState: active.terminalState ?? undefined,
      };
    }
    const prev = this.completedStates.get(runId);
    if (prev) {
      return { status: "already_finished", terminalState: prev };
    }
    return { status: "not_found" };
  }
}
