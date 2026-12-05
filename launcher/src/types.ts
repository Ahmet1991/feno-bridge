import languages from "../electron/languages.json";

export type Language = keyof typeof languages;
export type LauncherProfile = "production" | "development";
export type BrowserInteractionMode = "automatic" | "manual";
export type Surface = "browser" | "setup" | "mcp" | "activity" | "settings";

export interface LauncherState {
  version: 1;
  language: Language | null;
  onboardingComplete: boolean;
  githubOpened: boolean;
  xOpened: boolean;
  autoStart: boolean;
  keepRunningOnClose: boolean;
  showBrowserDuringTurns: boolean;
  browserInteractionMode: BrowserInteractionMode;
  experimentalBiggerContext: boolean;
  experimentalSkillAttachments: boolean;
  zeroRiskProEnabled: boolean;
  codexRouteEnabled: boolean;
  sidebarOpen: boolean;
  sidebarWidth: number;
  browserSmokePassed?: boolean;
  browserSmokeVersion?: string | null;
  coreSetupComplete?: boolean;
  codexCatalogVerified?: boolean;
  mcpSetupComplete?: boolean;
  mcpRuntimeInstalled?: boolean;
  codexRestartRequired?: boolean;
  mcpGuideStep: number;
  sessionRefreshReminderAt: string | null;
}

export interface BrowserState {
  status: "idle" | "loading" | "signed-out" | "ready" | "testing" | "running" | "error";
  message: string;
  url: string;
  title: string;
  authenticated: boolean;
  visible: boolean;
  surfaceActive: boolean;
  loading: boolean;
  canGoBack: boolean;
  canGoForward: boolean;
  zoomFactor: number;
  activeTabId: string;
  maxTabs: number;
  tabs: BrowserTabState[];
}

export interface BrowserTabState {
  id: string;
  traceId: string | null;
  title: string;
  status: "idle" | "loading" | "signed-out" | "ready" | "testing" | "running" | "error" | "aborted";
  loading: boolean;
  active: boolean;
  closable: boolean;
  interactionMode?: BrowserInteractionMode;
  manualState?: "awaiting-user" | "sent" | "running" | "completed" | "timed-out" | "cancelled" | "failed";
  manualDeadlineAt?: string;
  canCopyPrompt?: boolean;
  canConfirmSent?: boolean;
}

export interface LogRecord {
  at: string;
  level: "debug" | "info" | "warning" | "error";
  event: string;
  detail: Record<string, unknown>;
}

export interface DoctorCheck {
  id: string;
  status: "ok" | "warning" | "error";
  message: string;
  detail?: string;
  unprovenLocally?: boolean;
}

export interface DoctorReport {
  ok: boolean;
  mode?: "browser-only" | "full";
  checks: DoctorCheck[];
  /**
   * Present on reports the runtime produced. The launcher also synthesizes reports of its own,
   * which carry no such list, so read it defensively.
   */
  unproven?: string[];
}

export interface OperationState {
  name: string;
  status: "running" | "completed" | "failed";
  message: string;
}

export type UpdateState =
  | { status: "disabled" | "idle" | "checking" | "up-to-date" }
  | { status: "available" | "installing"; version: string }
  | { status: "downloading"; version: string; receivedBytes?: number; totalBytes?: number | null }
  | { status: "error"; message: string };

export interface LauncherSnapshot {
  profile: LauncherProfile;
  profilePaths: {
    coreHome: string;
    codexHome: string;
    userData: string;
  };
  state: LauncherState;
  browser: BrowserState | null;
  connectorName: string;
  connectorNames: Record<BrowserInteractionMode, string>;
  mcpCredentialsConfigured: boolean;
  logs: LogRecord[];
  urls: {
    github: string;
    x: string;
    connectors: string;
    tunnels: string;
    keys: string;
  };
  platform: string;
  packaged: boolean;
  version: string;
  smokePassed: boolean;
  operation: OperationState | null;
  update: UpdateState;
}

export interface LauncherApi {
  pcStatus():Promise<PcControlStatus>;
  pcCodexTaskFlag(key:'pcCodexTasks'|'pcCodexTasksConfirm'|'pcCodexTasksAutoResume'|'pcCodexTasksAntigravity',value:boolean):Promise<PcControlStatus>;
  pcCodexTasks():Promise<PcCodexTaskActivity[]>;
  pcCodexTaskLogs?(id:string):Promise<string[]>;
  pcCodexTaskStop(id:string):Promise<boolean>;
  pcAutoResumeStatus?():Promise<PcAutoResumeBinding|null>;
  pcAutoResumeArm?(taskId:string,url:string):Promise<PcAutoResumeBinding>;
  pcAutoResumeDisable?():Promise<boolean>;
  pcPickRoot():Promise<string|null>;
  pcApprove(selection:PcApprovalSelection):Promise<PcControlStatus>;
  pcRevoke():Promise<PcControlStatus>;
  pcDisableFullAccess():Promise<PcControlStatus>;
  pcAllowAll():Promise<PcControlStatus>;
  pcRetireDev(retired:boolean):Promise<PcControlStatus>;
  pcChromeToggle(enabled:boolean):Promise<{enabled:boolean;connected:boolean;version:string|null}>;
  pcChromeFolder():Promise<boolean>;
  pcChromeExtensions():Promise<boolean>;
  snapshot(): Promise<LauncherSnapshot>;
  setLanguage(language: Language): Promise<LauncherState>;
  openSocial(target: "github" | "x"): Promise<LauncherState>;
  completeOnboarding(language: Language, browserInteractionMode: BrowserInteractionMode): Promise<LauncherState>;
  openExternal(url: string): Promise<boolean>;
  setBrowserBounds(bounds: { x: number; y: number; width: number; height: number }): Promise<boolean>;
  setBrowserSurfaceActive(active: boolean): Promise<BrowserState>;
  showBrowser(): Promise<BrowserState>;
  hideBrowser(): Promise<BrowserState>;
  navigateBrowser(action: "back" | "forward" | "reload"): Promise<BrowserState>;
  zoomBrowser(action: "in" | "out" | "reset"): Promise<BrowserState>;
  selectBrowserTab(tabId: string): Promise<BrowserState>;
  closeBrowserTab(tabId: string): Promise<BrowserState>;
  copyManualPrompt(tabId: string): Promise<BrowserState>;
  confirmManualSent(tabId: string): Promise<BrowserState>;
  openLogin(): Promise<BrowserState>;
  openPasskeyLogin(): Promise<BrowserState>;
  continuePasskeyLogin(): Promise<boolean>;
  logoutChatGpt(): Promise<{ browser: BrowserState; state: LauncherState }>;
  dismissSessionReminder(): Promise<LauncherState>;
  smokeTest(): Promise<{ ok: boolean; effort: string; response: string }>;
  verifyMcp(): Promise<DoctorReport>;
  doctor(): Promise<DoctorReport>;
  cancelTurns(): Promise<{ stdout: string }>;
  uninstallIntegration(): Promise<{ cancelled: true } | { cancelled: false; state: LauncherState }>;
  setupCore(): Promise<{ ok: boolean; stdout: string; restartRequired: boolean }>;
  setupMcp(input: {
    tunnelId?: string;
    runtimeKey?: string;
    replace?: boolean;
    interactionMode?: BrowserInteractionMode;
  }): Promise<{ ok: boolean; stdout: string }>;
  setMcpStep(step: number): Promise<LauncherState>;
  setAutostart(enabled: boolean): Promise<{ state: LauncherState; supported: boolean; enabled: boolean }>;
  setBiggerContext(enabled: boolean): Promise<LauncherState>;
  setSkillAttachments(enabled: boolean): Promise<LauncherState>;
  setCodexRoute(enabled: boolean): Promise<LauncherState>;
  setZeroRiskPro(enabled: boolean): Promise<LauncherState>;
  setBrowserInteractionMode(mode: BrowserInteractionMode): Promise<{
    state: LauncherState;
    credentialsRequired: boolean;
    targetMode: BrowserInteractionMode;
  }>;
  setPreference(
    key: "keepRunningOnClose" | "showBrowserDuringTurns",
    value: boolean,
  ): Promise<LauncherState>;
  setSidebarState(state: { open: boolean; width: number }): Promise<LauncherState>;
  logs(limit?: number): Promise<LogRecord[]>;
  exportLogs(): Promise<string | null>;
  installUpdate(): Promise<boolean>;
  checkUpdate(): Promise<UpdateState>;
  windowState(): Promise<{ fullScreen: boolean; maximized: boolean }>;
  windowControl(action: "close" | "minimize" | "zoom"): void;
  onWindowStateChanged(listener: (state: { fullScreen: boolean; maximized: boolean }) => void): () => void;
  onStateChanged(listener: (state: LauncherState) => void): () => void;
  onBrowserState(listener: (state: BrowserState) => void): () => void;
  onOperation(listener: (state: OperationState) => void): () => void;
  onLog(listener: (record: LogRecord) => void): () => void;
  onUpdateState(listener: (state: UpdateState) => void): () => void;
}

export type PcCorePermission='files.read'|'files.write'|'jobs'|'terminal.exec'|'screen.read'|'desktop.input'|'desktop.advanced'|'apps.launch'|'screen.full'|'adb'|'runner'|'browser'|'chrome.user'|'codex.tasks';
export type AntigravityQuota=
  | {fiveHourPercent:number|null;fiveHourResetAt:string|null;weeklyPercent:number|null;weeklyResetAt:string|null;checkedAt:number}
  | {error:'not_signed_in'|'not_installed'|'failed'};
export interface PcCodexTaskActivity {taskId:string;title:string;worker?:'codex'|'antigravity';startedAt:number;subagentsStarted:number;activity?:string;activityAt?:number}
export interface PcAutoResumeBinding {taskId:string;url:string;tabId:number;expiresAt:number;delivery:'pending'|'claimed'|'delivered'|'needs_review'|'disabled';expired?:boolean;followingUntil?:number;automatic?:boolean}
export interface PcApprovalSelection {durationMs:number|null;roots:string[];permissions:PcCorePermission[];allowedApps:string[]}
export interface PcControlStatus {
  enabled:boolean;available:boolean;profileId?:'pc2-normal'|'pc2-dev';expiresAt?:number|null;fullAccess?:boolean;
  pcCodexTasks?:boolean;pcCodexTasksConfirm?:boolean;pcCodexTasksAutoResume?:boolean;pcCodexTasksAntigravity?:boolean;
  antigravityInstalled?:boolean;antigravityQuota?:AntigravityQuota|null;allowAllSupported?:boolean;
  coordinationReady?:boolean;lastAutoStop?:{at:number;reason:string;code:string};
  devMode?:'not-installed'|'retired'|'running'|'compatible'|'unverified';devRetired?:boolean;
  roots:string[];permissions:PcCorePermission[];allowedApps:string[];permanentApprovalSaved?:boolean;persistentRevocationPending?:boolean;
  permissionDetails?:Record<string,{title:string;description:string;risk:string}>;
  applicationCatalog?:{id:string;title:string;launchable:boolean}[];
  chrome?:{enabled:boolean;connected:boolean;version:string|null};chromeAvailable?:boolean;
}

declare global {
  interface Window {
    codexWebLauncher?: LauncherApi;
  }
}
