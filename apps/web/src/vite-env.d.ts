/// <reference types="vite/client" />

interface ImportMetaEnv {
  /** Set by a production build of `apps/web`; see `vite-plugin-renderer-security.ts`. */
  readonly ORKESTRATOR_DESIGN_FRAME_DOCUMENT?: string;
  /** Set by a production build of `apps/web`; the static HTML presentation frame. */
  readonly ORKESTRATOR_STATIC_HTML_FRAME_DOCUMENT?: string;
  /** `"unavailable"` in a build whose hosting policy cannot run the frame. */
  readonly ORKESTRATOR_STATIC_HTML_PRESENTATION?: string;
  /** The dev launcher's profile flavor (`development` or `agent-test`); unset in builds. */
  readonly VITE_ORKESTRATOR_PROFILE_FLAVOR?: string;
}

interface Window {
  __orkestratorClientPlatform?:
    "desktop-browser" | "ios-wkwebview" | "ipad-wkwebview" | "iphone-wkwebview";
  /** Set by the iOS app while the device is on cellular, a hotspot or Low Data Mode. */
  __orkestratorReducedDataUse?: boolean;
  /**
   * iOS app only (its document-start bridge script): native shell controls.
   * `setWebInspectable` lets Safari's Web Inspector attach to this page while
   * renderer debug logging is on; the shell turns it off again on every
   * navigation.
   */
  orkestratorNativeShell?: {
    setWebInspectable?(enabled: boolean): Promise<unknown>;
  };
  orkestratorGateway?: {
    enabled: boolean;
    /** True when gateway metadata was supplied by the Electron preload. */
    desktop?: boolean;
    /**
     * Electron only: the gateway leads back to this computer's own backend, as
     * when a command node on another machine shows this computer as a leaf.
     */
    backendOnThisDevice?: boolean;
    /** Backend origin used when the renderer was loaded from a separate host. */
    baseUrl?: string;
    /**
     * Electron only: the current origin of the window's machine. A tunnelled
     * route's local port can change after a reconnect, so direct URLs call
     * this instead of keeping `baseUrl` from page load.
     */
    resolveBaseUrl?: () => string;
  };
  /**
   * Electron only: the machine this renderer is bound to, for presentation
   * storage namespaces. Never a route, port or credential.
   */
  orkestratorDesktopIdentity?: {
    connectionId: string;
    backendId: string | null;
    legacyOrigin: string | null;
    /**
     * This computer's own backend installation id, null until known: a node
     * is on this device exactly when its id equals this
     * (`backendOnThisDevice(nodeId)` in `lib/gateway-url.ts`).
     */
    localInstallationId?: string | null;
  };
  /**
   * Electron only, on a local window using the direct gateway transport: the
   * preload's API and the backend's origin, never a credential. `web-gateway`
   * composes `orkestrator` from them.
   */
  orkestratorDesktopHost?: {
    api: NonNullable<Window["orkestrator"]>;
    baseUrl: string;
    /**
     * The local backend's origin now (main's gateway snapshot, read again), or
     * null when this window is no longer on Local. A service that restarts on
     * another port changes it; `LOCAL_GATEWAY_MOVED_EVENT` says when.
     */
    resolveBaseUrl?: () => string | null;
  };
  orkestrator?: {
    /** Electron owns physical shortcut input and restores native-view focus. */
    keyboardShortcuts?: { closed(): Promise<void> };
    /** Electron windows keep focus and renderer storage independent. */
    isolatedViewState?: true;
    /** Electron also takes `{ nodeId?, envelope? }`; an absent `nodeId` is the command node. */
    invoke<T = unknown>(
      command: string,
      args?: Record<string, unknown>,
      options?: { nodeId?: string; envelope?: Record<string, unknown> },
    ): Promise<T>;
    /**
     * Browser gateway (and a local desktop window on the direct gateway
     * transport) only: the command node's hello, `null` when it answered
     * none (plan item 2011). Electron's IPC windows read it from
     * `nodes.gateway(commandNodeId)` instead.
     */
    hello?(): Promise<unknown>;
    /**
     * Electron only: another node through this window's scope on it. Refusals
     * lead their message with `[code] ` (`unknown-node`, `node-scope-closed`, ...;
     * `@orkestrator/protocol/contract/node-refusal`).
     */
    node?(nodeId: string): {
      readonly nodeId: string;
      invoke<T = unknown>(
        command: string,
        args?: Record<string, unknown>,
        options?: { envelope?: Record<string, unknown> },
      ): Promise<T>;
      listen<T = unknown>(event: string, callback: (payload: T) => void): () => void;
      openRoute?(): unknown;
      eventStreamReady(event: string, openId?: string): Promise<void>;
      eventStreamConnection: {
        state(): "idle" | "connecting" | "connected" | "disconnected";
        subscribe(
          listener: (state: "idle" | "connecting" | "connected" | "disconnected") => void,
        ): () => void;
      };
    };
    /** Electron only: release and read a node scope's snapshot (`node(id)` opens it). */
    nodes?: {
      release(nodeId: string): Promise<void>;
      gateway(nodeId: string): Promise<unknown>;
    };
    listen<T = unknown>(event: string, callback: (payload: T) => void): () => void;
    /** Browser gateway only: resolves once the event's filtered stream is live. */
    eventStreamReady?(event: string): Promise<void>;
    /**
     * Browser gateway only: replaces whatever carries a terminal session's
     * output (`NodeTransport.recoverTerminalOutput`). False when nothing does.
     */
    recoverTerminalOutput?(sessionId: string): boolean;
    /**
     * Browser gateway only: whether the authoritative main event stream is up.
     * Electron reports transport state through `connections` instead.
     */
    eventStreamConnection?: {
      state(): import("@/lib/native/web-gateway").GatewayEventStreamConnectionState;
      subscribe(
        listener: (
          state: import("@/lib/native/web-gateway").GatewayEventStreamConnectionState,
        ) => void,
      ): () => void;
    };
    clipboard: {
      readText(): Promise<string>;
      writeText(text: string): Promise<void>;
      readImage(): Promise<{
        width: number;
        height: number;
        /** Electron transport. Browser gateways return the original Blob. */
        dataUrl?: string;
        /** Browser-only transport, retained to allow bounded bitmap decoding. */
        blob?: Blob;
      } | null>;
      /**
       * Desktop only: one entry with an HTML flavor and a plain-text flavor of
       * the same content. Absent from browser gateway shells.
       */
      writeHtml?(html: string, text: string): Promise<void>;
      /** Copies a PNG; `webpDataUrl` adds a WebP of the same image to the entry. */
      writeImage(dataUrl: string, options?: { webpDataUrl?: string }): Promise<void>;
    };
    /** Electron only: opens web URLs with the client operating system. */
    shell?: {
      openExternal(url: string): Promise<void>;
    };
    /** Electron only: captures this page for the Report a bug sheet. */
    bugReport?: {
      captureWindow(): Promise<string>;
    };
    /** Electron only: checks protected macOS folders before agent work begins. */
    permissions?: {
      getMacOsStatus(): Promise<
        import("@orkestrator/protocol/macos-permissions").MacOsPermissionsStatus
      >;
      /** The initial Local workspace's launch grant, consumed once. This call never walks. */
      getMacOsHandoff?(): Promise<
        import("@orkestrator/protocol/macos-permissions").MacOsPermissionsStatus | null
      >;
      openMacOsSettings(
        pane: import("@orkestrator/protocol/macos-permissions").MacOsPrivacySettingsPane,
      ): Promise<void>;
    };
    webClient?: {
      getStatus(): Promise<import("./types/webClient").WebClientStatus>;
      setEnabled(enabled: boolean): Promise<import("./types/webClient").WebClientStatus>;
      resetServe(): Promise<import("./types/webClient").WebClientStatus>;
      getTokenSettings(): Promise<import("./types/webClient").GatewayTokenSettings>;
      setToken(token: string): Promise<import("./types/webClient").GatewayTokenSettings>;
    };
    connections?: {
      list(): Promise<import("@orkestrator/protocol/connections").ConnectionList>;
      probe(connectionId: string): Promise<boolean>;
      connect(
        input: import("@orkestrator/protocol/connections").ConnectToRemoteInput,
      ): Promise<import("@orkestrator/protocol/connections").ConnectionList>;
      /**
       * iOS app only: opens the app's own server editor, so the address and
       * token are typed natively and never into this page. Resolves once the
       * editor is shown; the app saves and opens the server itself.
       */
      addInNativeEditor?(): Promise<boolean>;
      /**
       * iOS app only: saves a server through the app's own editor, so its
       * token is typed natively and never into this page. The editor opens
       * with `address` (when given) and an empty token, and saving there
       * keeps the current server open. Resolves with the saved list once the
       * user saves; rejects when they close the editor, when the editor is
       * already open, or when this page goes away first. Absent on iOS apps
       * that predate it, which keep the in-page form.
       */
      connectInNativeEditor?(input: {
        address?: string;
      }): Promise<import("@orkestrator/protocol/connections").ConnectionList>;
      updateToken(
        connectionId: string,
        token: string,
      ): Promise<import("@orkestrator/protocol/connections").ConnectionList>;
      use(
        connectionId: string,
      ): Promise<import("@orkestrator/protocol/connections").ConnectionList>;
      /** Electron only: what making a machine the command node would hand over. */
      previewCommandHandover?(
        targetConnectionId: string,
      ): Promise<import("@orkestrator/protocol/command-nodes").CommandHandoverPreviewResult>;
      /** Electron only: make a machine the command node and switch this window to it. */
      handOverCommand?(input: {
        targetConnectionId: string;
        nodeIds?: string[];
        connectionIds: string[];
        includeSelf: boolean;
        confirmation?: import("@orkestrator/protocol/command-nodes").CommandHandoverConfirmation;
      }): Promise<import("@orkestrator/protocol/command-nodes").CommandHandoverResult | null>;
      forget(
        connectionId: string,
      ): Promise<import("@orkestrator/protocol/connections").ConnectionList>;
      /** Electron only: opens a saved connection without switching this renderer. */
      openWindow?(connectionId: string, coordinatorProjectId?: string): Promise<void>;
      /** Electron only: uses a saved, authenticated connection to an attached controller. */
      findCleanupCoordinator?(
        hint: string,
      ): Promise<{ connectionId: string; projectId: string } | null>;
      /** Electron only (qualified platforms): adds a managed SSH route. */
      connectSsh?(
        input: import("@orkestrator/protocol/connections").ConnectSshRouteInput,
      ): Promise<import("@orkestrator/protocol/connections").ConnectionList>;
      probeSshHostKey?(input: { destination: string; sshPort?: number }): Promise<{
        probeId: string;
        destination: string;
        fingerprints: Array<{ type: string; fingerprint: string }>;
      }>;
      trustSshHostKey?(probeId: string): Promise<{ added: number }>;
      removeRoute?(
        connectionId: string,
        routeId: string,
      ): Promise<import("@orkestrator/protocol/connections").ConnectionList>;
      setRouteOrder?(
        connectionId: string,
        routeIds: string[],
      ): Promise<import("@orkestrator/protocol/connections").ConnectionList>;
      setRouteEnabled?(
        connectionId: string,
        routeId: string,
        enabled: boolean,
      ): Promise<import("@orkestrator/protocol/connections").ConnectionList>;
      useRoute?(
        connectionId: string,
        routeId: string,
      ): Promise<import("@orkestrator/protocol/connections").ConnectionList>;
      setAutoConnect?(
        connectionId: string,
        autoConnect: boolean,
      ): Promise<import("@orkestrator/protocol/connections").ConnectionList>;
      setFeatures?(features: {
        federation?: boolean;
        sshRoutes?: boolean;
        routeFallback?: boolean;
      }): Promise<import("@orkestrator/protocol/connections").ConnectionList>;
      answerSshPrompt?(promptId: string, answer: string | null): void;
    };
    process: {
      exit(code?: number): Promise<void>;
      /** Electron only: relaunches the application to recover owned services. */
      restart?(): Promise<void>;
    };
    window: {
      startDragging(): Promise<void>;
      /** Electron only. Browser gateway implementations return false. */
      setZoomFactor?(factor: number): Promise<boolean>;
      recordOpenTiming?(report: unknown): Promise<void>;
      /**
       * Electron only: this renderer's `orkestrator:debug` preference, so the
       * Help menu offers Open Developer Tools while it is on.
       */
      setRendererDebugLogging?(enabled: boolean): Promise<boolean>;
      /**
       * Electron only: the environments that need the user (`environmentKey`)
       * and the one this window shows while focused, for the app icon's count.
       */
      reportAttention?(report: { environments: string[]; viewing: string | null }): Promise<void>;
      /** Electron only: whether this window, of all open ones, shows a notification. */
      claimNotification?(attentionId: string, environment: string): Promise<boolean>;
      /** Electron only: the alerts the user settled here, for the app's other windows. */
      shareAttentionDecisions?(decisions: { key: string; removed: boolean }[]): Promise<void>;
      /** Electron only: those of the other windows, now and on each change. Returns its stop. */
      onAttentionDecisions?(
        listener: (decisions: { key: string; removed: boolean }[]) => void,
      ): () => void;
    };
    /** Electron only: the sandboxed live host for interactive transcript artifacts. */
    artifactHost?: import("@orkestrator/protocol/artifact-host-ipc").ArtifactHostApi;
    /** Electron only: whether the computer running the app is kept awake. */
    keepAwake?: import("@orkestrator/protocol/keep-awake").KeepAwakeApi;
    browserPreview?: {
      attach(
        input: import("@orkestrator/protocol/browser-preview").BrowserPreviewAttachInput,
      ): Promise<import("@orkestrator/protocol/browser-preview").BrowserPreviewState>;
      setBounds(
        tabId: string,
        bounds: import("@orkestrator/protocol/browser-preview").BrowserPreviewBounds,
      ): Promise<import("@orkestrator/protocol/browser-preview").BrowserPreviewState>;
      setVisible(
        tabId: string,
        visible: boolean,
      ): Promise<import("@orkestrator/protocol/browser-preview").BrowserPreviewState | null>;
      goBack(
        tabId: string,
      ): Promise<import("@orkestrator/protocol/browser-preview").BrowserPreviewState>;
      goForward(
        tabId: string,
      ): Promise<import("@orkestrator/protocol/browser-preview").BrowserPreviewState>;
      reload(
        tabId: string,
      ): Promise<import("@orkestrator/protocol/browser-preview").BrowserPreviewState>;
      openDevTools(
        tabId: string,
      ): Promise<import("@orkestrator/protocol/browser-preview").BrowserPreviewState>;
      /** Demonstration recording (feature 20); present only on desktop builds that implement it. */
      trace?: import("@orkestrator/protocol/browser-preview").BrowserPreviewTraceApi;
      /**
       * Trusted web annotation capture (selection, pending spool, pins).
       * Present only on desktop builds that implement it; feature-detect.
       */
      capture?: import("@orkestrator/protocol/browser-preview").BrowserPreviewCaptureApi;
      destroy(tabId: string): Promise<void>;
      /** Present on desktop builds with service previews. */
      resetServiceSiteData?(
        target: import("@orkestrator/protocol/browser-preview").BrowserPreviewServiceTarget,
      ): Promise<void>;
      /** Present on desktop builds with private preview publication. */
      openServiceExternally?(
        target: import("@orkestrator/protocol/browser-preview").BrowserPreviewServiceTarget,
        options?: { nodeId?: string },
      ): Promise<void>;
      /** Present on desktop builds that can copy a browser sign-in into a preview. */
      startSessionImport?(
        tabId: string,
      ): Promise<import("@orkestrator/protocol/browser-preview").BrowserPreviewState>;
      dismissSessionNotice?(
        tabId: string,
      ): Promise<import("@orkestrator/protocol/browser-preview").BrowserPreviewState>;
      openServiceSignIn?(
        tabId: string,
        port: number,
      ): Promise<import("@orkestrator/protocol/browser-preview").BrowserPreviewState>;
    };
  };
}
