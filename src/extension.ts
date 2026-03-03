import * as vscode from 'vscode';

type Platform = 'ios' | 'android' | 'web';
type ScanScope = 'paddedVisible' | 'file';
interface DetectionResult {
  platform: Platform | null;
  loading: boolean;
}

interface ExtensionConfig {
  enabled: boolean;
  debounceMs: number;
  scanScope: ScanScope;
  visiblePaddingLines: number;
  loadingRetryMs: number;
  maxLoadingRetries: number;
  debugLogs: boolean;
  debugAlwaysShowBadge: boolean;
  debugShowActivationToast: boolean;
}

const DEBUG_ICON = '🧪';

const PLATFORM_ONLY_PATTERNS: Record<Platform, RegExp> = {
  ios: /\bios\s+only\b|\bonly\s+on\s+ios\b|\bios-specific\b/i,
  android: /\bandroid\s+only\b|\bonly\s+on\s+android\b|\bandroid-specific\b/i,
  web: /\bweb\s+only\b|\bonly\s+on\s+web\b|\bweb-specific\b/i
};

class PlatformPropBadgeController implements vscode.Disposable {
  private readonly iosDecoration: vscode.TextEditorDecorationType;
  private readonly androidDecoration: vscode.TextEditorDecorationType;
  private readonly webDecoration: vscode.TextEditorDecorationType;

  private readonly debugDecoration = vscode.window.createTextEditorDecorationType({
    before: {
      contentText: DEBUG_ICON,
      color: new vscode.ThemeColor('editorWarning.foreground'),
      margin: '0 0.25em 0 0'
    },
    rangeBehavior: vscode.DecorationRangeBehavior.ClosedClosed
  });

  private readonly output = vscode.window.createOutputChannel('Platform Prop Badges');
  private readonly disposables: vscode.Disposable[] = [];
  private readonly updateTimers = new Map<string, NodeJS.Timeout>();
  private readonly hoverCache = new Map<string, Platform | null>();
  private readonly loadingRetryState = new Map<string, { version: number; attempts: number }>();
  private readonly lastVisibleScanWindow = new Map<string, string>();
  private updateEpoch = 0;

  constructor(context: vscode.ExtensionContext) {
    this.iosDecoration = this.createIconDecoration(vscode.Uri.joinPath(context.extensionUri, 'assets', 'ios.svg'), 20, '-0.25em', "0.25em");
    this.androidDecoration = this.createIconDecoration(vscode.Uri.joinPath(context.extensionUri, 'assets', 'android.svg'), 16, '0.25em', "0");
    this.webDecoration = this.createIconDecoration(vscode.Uri.joinPath(context.extensionUri, 'assets', 'web.svg'), 16, '0.25em', "0");

    this.disposables.push(
      vscode.window.onDidChangeActiveTextEditor(() => this.scheduleAllVisibleEditors()),
      vscode.window.onDidChangeVisibleTextEditors(() => this.scheduleAllVisibleEditors()),
      vscode.workspace.onDidChangeTextDocument((event) => {
        this.clearHoverCacheForDocument(event.document.uri);
        this.clearScanWindowForDocument(event.document.uri);
        this.scheduleEditorForDocument(event.document.uri);
      }),
      vscode.window.onDidChangeTextEditorVisibleRanges((event) => this.scheduleEditor(event.textEditor, 'visible')),
      vscode.workspace.onDidChangeConfiguration((event) => {
        if (event.affectsConfiguration('platformPropBadges')) {
          this.scheduleAllVisibleEditors();
        }
      }),
      vscode.languages.onDidChangeDiagnostics((event) => {
        for (const uri of event.uris) {
          this.scheduleEditorForDocument(uri);
        }
      }),
      vscode.commands.registerCommand('platformPropBadges.refresh', () => this.scheduleAllVisibleEditors()),
      vscode.commands.registerCommand('platformPropBadges.showLogs', () => this.output.show(true)),
      this.iosDecoration,
      this.androidDecoration,
      this.webDecoration,
      this.debugDecoration,
      this.output
    );

    context.subscriptions.push(this);

    this.log('Extension activated.');
    if (this.getConfig().debugShowActivationToast) {
      vscode.window.showInformationMessage('Platform Prop Badges activated.');
    }

    this.scheduleAllVisibleEditors();
  }

  private createIconDecoration(iconPath: vscode.Uri, sizePx: number, marginRight: string, marginBottom: string): vscode.TextEditorDecorationType {
    return vscode.window.createTextEditorDecorationType({
      before: {
        contentIconPath: iconPath,
        width: `${sizePx}px`,
            height: `${sizePx}px`,
        margin: `0 ${marginRight} ${marginBottom} 0`,
        textDecoration: 'none; vertical-align: middle;'
      },
      rangeBehavior: vscode.DecorationRangeBehavior.ClosedClosed
    });
  }

  dispose(): void {
    for (const timer of this.updateTimers.values()) {
      clearTimeout(timer);
    }

    this.updateTimers.clear();
    this.hoverCache.clear();

    for (const disposable of this.disposables) {
      disposable.dispose();
    }
  }

  private getConfig(uri?: vscode.Uri): ExtensionConfig {
    const config = vscode.workspace.getConfiguration('platformPropBadges', uri);
    return {
      enabled: config.get<boolean>('enabled', true),
      debounceMs: config.get<number>('debounceMs', 300),
      scanScope: config.get<ScanScope>('scanScope', 'paddedVisible'),
      visiblePaddingLines: config.get<number>('visiblePaddingLines', 120),
      loadingRetryMs: config.get<number>('loadingRetryMs', 700),
      maxLoadingRetries: config.get<number>('maxLoadingRetries', 8),
      debugLogs: config.get<boolean>('debugLogs', true),
      debugAlwaysShowBadge: config.get<boolean>('debugAlwaysShowBadge', false),
      debugShowActivationToast: config.get<boolean>('debugShowActivationToast', true)
    };
  }

  private log(message: string, uri?: vscode.Uri): void {
    if (!this.getConfig(uri).debugLogs) {
      return;
    }

    this.output.appendLine(`[${new Date().toISOString()}] ${message}`);
  }

  private scheduleAllVisibleEditors(): void {
    for (const editor of vscode.window.visibleTextEditors) {
      this.scheduleEditor(editor);
    }
  }

  private scheduleEditorForDocument(uri: vscode.Uri): void {
    for (const editor of vscode.window.visibleTextEditors) {
      if (editor.document.uri.toString() === uri.toString()) {
        this.scheduleEditor(editor);
      }
    }
  }

  private scheduleEditor(editor: vscode.TextEditor, reason: 'default' | 'visible' = 'default'): void {
    const config = this.getConfig(editor.document.uri);
    const { enabled, debounceMs } = config;

    if (!this.isSupportedLanguage(editor.document.languageId) || !enabled) {
      this.clearEditorDecorations(editor);
      return;
    }

    const editorKey = editor.document.uri.toString();
    const scanRanges = this.getScanRanges(editor.document, editor.visibleRanges, config);
    const scanWindowKey = this.createScanWindowKey(editor.document, scanRanges, config);

    if (reason === 'visible') {
      const previous = this.lastVisibleScanWindow.get(editorKey);
      if (scanWindowKey === previous) {
        return;
      }
    }
    this.lastVisibleScanWindow.set(editorKey, scanWindowKey);

    const existingTimer = this.updateTimers.get(editorKey);

    if (existingTimer) {
      clearTimeout(existingTimer);
    }

    const timer = setTimeout(() => {
      this.updateTimers.delete(editorKey);
      this.updateEditorDecorations(editor).catch((error: unknown) => {
        const message = error instanceof Error ? error.message : String(error);
        this.log(`Update failed for ${editor.document.uri.fsPath}: ${message}`, editor.document.uri);
        console.error(`platform-prop-badges update failed: ${message}`);
      });
    }, debounceMs);

    this.updateTimers.set(editorKey, timer);
  }

  private scheduleEditorWithDelay(editor: vscode.TextEditor, delayMs: number): void {
    if (!this.isSupportedLanguage(editor.document.languageId)) {
      return;
    }

    const editorKey = editor.document.uri.toString();
    const existingTimer = this.updateTimers.get(editorKey);

    if (existingTimer) {
      clearTimeout(existingTimer);
    }

    const timer = setTimeout(() => {
      this.updateTimers.delete(editorKey);
      this.updateEditorDecorations(editor).catch((error: unknown) => {
        const message = error instanceof Error ? error.message : String(error);
        this.log(`Retry update failed for ${editor.document.uri.fsPath}: ${message}`, editor.document.uri);
      });
    }, delayMs);

    this.updateTimers.set(editorKey, timer);
  }

  private async updateEditorDecorations(editor: vscode.TextEditor): Promise<void> {
    const runEpoch = ++this.updateEpoch;
    const document = editor.document;
    const config = this.getConfig(document.uri);
    const scanRanges = this.getScanRanges(document, editor.visibleRanges, config);
    const candidates = await this.collectCandidateRanges(document, scanRanges);

    if (candidates.length === 0) {
      this.clearEditorDecorations(editor);
      this.log(`No property candidates in visible ranges for ${document.uri.fsPath}`, document.uri);
      return;
    }

    const iosRanges: vscode.Range[] = [];
    const androidRanges: vscode.Range[] = [];
    const webRanges: vscode.Range[] = [];
    let hasLoadingHovers = false;

    const detections = await Promise.all(
      candidates.map(async (range) => ({
        range,
        result: await this.detectPlatformForRange(document, range)
      }))
    );

    if (runEpoch !== this.updateEpoch || editor.document !== document) {
      this.log(`Skipped stale decoration run for ${document.uri.fsPath}`, document.uri);
      return;
    }

    for (const detection of detections) {
      if (detection.result.loading) {
        hasLoadingHovers = true;
      }

      if (detection.result.platform === 'ios') {
        iosRanges.push(detection.range);
      } else if (detection.result.platform === 'android') {
        androidRanges.push(detection.range);
      } else if (detection.result.platform === 'web') {
        webRanges.push(detection.range);
      }
    }

    editor.setDecorations(this.iosDecoration, iosRanges);
    editor.setDecorations(this.androidDecoration, androidRanges);
    editor.setDecorations(this.webDecoration, webRanges);
    editor.setDecorations(this.debugDecoration, config.debugAlwaysShowBadge ? candidates : []);

    this.log(
      `Decorated ${document.uri.fsPath}: candidates=${candidates.length}, ios=${iosRanges.length}, android=${androidRanges.length}, web=${webRanges.length}, loading=${hasLoadingHovers}, testBadge=${config.debugAlwaysShowBadge}`,
      document.uri
    );

    if (!hasLoadingHovers) {
      this.loadingRetryState.delete(document.uri.toString());
      return;
    }

    const retryKey = document.uri.toString();
    const previous = this.loadingRetryState.get(retryKey);
    const attempts = previous && previous.version === document.version ? previous.attempts + 1 : 1;

    if (attempts > config.maxLoadingRetries) {
      this.log(
        `Hover content remained in loading state for ${attempts - 1} retries (${document.uri.fsPath}). Stopping retries.`,
        document.uri
      );
      return;
    }

    this.loadingRetryState.set(retryKey, { version: document.version, attempts });
    this.log(
      `Hover docs still loading for ${document.uri.fsPath}; retry ${attempts}/${config.maxLoadingRetries} in ${config.loadingRetryMs}ms`,
      document.uri
    );
    this.scheduleEditorWithDelay(editor, config.loadingRetryMs);
  }

  private async collectCandidateRanges(document: vscode.TextDocument, scanRanges: readonly vscode.Range[]): Promise<vscode.Range[]> {
    const seenStarts = new Set<number>();
    const results: vscode.Range[] = [];

    const addRanges = (ranges: readonly vscode.Range[]) => {
      for (const range of ranges) {
        if (!this.isInRanges(range.start, scanRanges)) {
          continue;
        }

        const startOffset = document.offsetAt(range.start);
        if (seenStarts.has(startOffset)) {
          continue;
        }

        seenStarts.add(startOffset);
        results.push(range);
      }
    };

    addRanges(this.collectJsxAttributeCandidates(document, scanRanges));
    addRanges(await this.collectPropertyDeclarationCandidates(document, scanRanges));
    return results;
  }

  private clearEditorDecorations(editor: vscode.TextEditor): void {
    editor.setDecorations(this.iosDecoration, []);
    editor.setDecorations(this.androidDecoration, []);
    editor.setDecorations(this.webDecoration, []);
    editor.setDecorations(this.debugDecoration, []);
  }

  private isSupportedLanguage(languageId: string): boolean {
    return (
      languageId === 'javascriptreact' ||
      languageId === 'typescriptreact' ||
      languageId === 'javascript' ||
      languageId === 'typescript'
    );
  }

  private collectJsxAttributeCandidates(document: vscode.TextDocument, scanRanges: readonly vscode.Range[]): vscode.Range[] {
    const seenStarts = new Set<number>();
    const results: vscode.Range[] = [];

    for (const scanRange of scanRanges) {
      const text = document.getText(scanRange);
      const offsetBase = document.offsetAt(scanRange.start);
      const propPattern = /\b([A-Za-z_][\w]*)\s*=\s*(?=[{"'])/g;

      let match: RegExpExecArray | null;
      while ((match = propPattern.exec(text)) !== null) {
        const propName = match[1];
        const localStart = match.index;

        if (!this.isInsideJsxTag(text, localStart)) {
          continue;
        }

        const absoluteStart = offsetBase + localStart;
        if (seenStarts.has(absoluteStart)) {
          continue;
        }

        seenStarts.add(absoluteStart);

        const start = document.positionAt(absoluteStart);
        const end = start.translate(0, propName.length);
        results.push(new vscode.Range(start, end));
      }
    }

    return results;
  }

  private async collectPropertyDeclarationCandidates(
    document: vscode.TextDocument,
    scanRanges: readonly vscode.Range[]
  ): Promise<vscode.Range[]> {
    const symbols = await vscode.commands.executeCommand<
      readonly vscode.DocumentSymbol[] | readonly vscode.SymbolInformation[] | undefined
    >('vscode.executeDocumentSymbolProvider', document.uri);

    if (!symbols || symbols.length === 0) {
      return [];
    }

    const results: vscode.Range[] = [];

    if (this.isDocumentSymbolArray(symbols)) {
      const walk = (items: readonly vscode.DocumentSymbol[]) => {
        for (const item of items) {
          if (this.isPropertySymbolKind(item.kind) && this.isInRanges(item.selectionRange.start, scanRanges)) {
            results.push(item.selectionRange);
          }

          if (item.children.length > 0) {
            walk(item.children);
          }
        }
      };

      walk(symbols);
      return results;
    }

    for (const symbol of symbols) {
      if (!this.isPropertySymbolKind(symbol.kind)) {
        continue;
      }

      const range = symbol.location.range;
      if (this.isInRanges(range.start, scanRanges)) {
        results.push(range);
      }
    }

    return results;
  }

  private isDocumentSymbolArray(
    symbols: readonly vscode.DocumentSymbol[] | readonly vscode.SymbolInformation[]
  ): symbols is readonly vscode.DocumentSymbol[] {
    return 'selectionRange' in symbols[0];
  }

  private isPropertySymbolKind(kind: vscode.SymbolKind): boolean {
    return (
      kind === vscode.SymbolKind.Property ||
      kind === vscode.SymbolKind.Field ||
      kind === vscode.SymbolKind.Method
    );
  }

  private isInRanges(position: vscode.Position, ranges: readonly vscode.Range[]): boolean {
    return ranges.some((range) => range.contains(position));
  }

  private getScanRanges(
    document: vscode.TextDocument,
    visibleRanges: readonly vscode.Range[],
    config: ExtensionConfig
  ): vscode.Range[] {
    if (config.scanScope === 'file' || visibleRanges.length === 0) {
      return [this.getFullDocumentRange(document)];
    }

    const expanded = visibleRanges.map((range) => this.expandRangeByLines(document, range, config.visiblePaddingLines));
    return this.mergeRanges(expanded);
  }

  private getFullDocumentRange(document: vscode.TextDocument): vscode.Range {
    const lastLine = document.lineCount - 1;
    const lastChar = document.lineAt(lastLine).text.length;
    return new vscode.Range(new vscode.Position(0, 0), new vscode.Position(lastLine, lastChar));
  }

  private expandRangeByLines(document: vscode.TextDocument, range: vscode.Range, paddingLines: number): vscode.Range {
    const startLine = Math.max(0, range.start.line - paddingLines);
    const endLine = Math.min(document.lineCount - 1, range.end.line + paddingLines);
    const endChar = document.lineAt(endLine).text.length;
    return new vscode.Range(new vscode.Position(startLine, 0), new vscode.Position(endLine, endChar));
  }

  private mergeRanges(ranges: readonly vscode.Range[]): vscode.Range[] {
    if (ranges.length <= 1) {
      return [...ranges];
    }

    const sorted = [...ranges].sort((a, b) => {
      if (a.start.line !== b.start.line) {
        return a.start.line - b.start.line;
      }

      return a.start.character - b.start.character;
    });

    const merged: vscode.Range[] = [sorted[0]];

    for (let i = 1; i < sorted.length; i += 1) {
      const current = sorted[i];
      const last = merged[merged.length - 1];
      const overlaps = current.start.isBeforeOrEqual(last.end) || current.start.line <= last.end.line + 1;

      if (!overlaps) {
        merged.push(current);
        continue;
      }

      const maxEnd = current.end.isAfter(last.end) ? current.end : last.end;
      merged[merged.length - 1] = new vscode.Range(last.start, maxEnd);
    }

    return merged;
  }

  private createScanWindowKey(
    document: vscode.TextDocument,
    ranges: readonly vscode.Range[],
    config: ExtensionConfig
  ): string {
    const rangeKey = ranges
      .map((range) => `${range.start.line}:${range.start.character}-${range.end.line}:${range.end.character}`)
      .join('|');
    return `${document.version}:${config.scanScope}:${config.visiblePaddingLines}:${rangeKey}`;
  }

  private isInsideJsxTag(text: string, index: number): boolean {
    const prefix = text.slice(0, index);
    const lastOpen = prefix.lastIndexOf('<');
    const lastClose = prefix.lastIndexOf('>');

    if (lastOpen === -1 || lastClose > lastOpen) {
      return false;
    }

    const maybeClosingTag = prefix[lastOpen + 1];
    return maybeClosingTag !== '/';
  }

  private async detectPlatformForRange(document: vscode.TextDocument, range: vscode.Range): Promise<DetectionResult> {
    const startOffset = document.offsetAt(range.start);
    const cacheKey = `${document.uri.toString()}:${document.version}:${startOffset}`;
    const cached = this.hoverCache.get(cacheKey);

    if (cached !== undefined) {
      return { platform: cached, loading: false };
    }

    const hovers = await vscode.commands.executeCommand<vscode.Hover[]>(
      'vscode.executeHoverProvider',
      document.uri,
      range.start
    );

    const detected = this.detectPlatformFromHovers(hovers ?? []);
    if (!detected.loading) {
      this.hoverCache.set(cacheKey, detected.platform);
    }

    return detected;
  }

  private detectPlatformFromHovers(hovers: readonly vscode.Hover[]): DetectionResult {
    const platforms = new Set<Platform>();
    let sawLoadingPlaceholder = false;

    for (const hover of hovers) {
      const text = this.hoverToText(hover);
      if (this.isLoadingHoverText(text)) {
        sawLoadingPlaceholder = true;
      }
      this.collectPlatformsFromText(text, platforms);
    }

    if (platforms.size === 1) {
      const [platform] = [...platforms];
      return { platform: platform ?? null, loading: false };
    }

    return { platform: null, loading: sawLoadingPlaceholder };
  }

  private isLoadingHoverText(text: string): boolean {
    return /\(\s*loading\.\.\.\s*\)|\bloading\.\.\.\b/i.test(text);
  }

  private hoverToText(hover: vscode.Hover): string {
    return hover.contents
      .map((content) => {
        if (typeof content === 'string') {
          return content;
        }

        if (content instanceof vscode.MarkdownString) {
          return content.value;
        }

        return content.value;
      })
      .join('\n');
  }

  private collectPlatformsFromText(text: string, target: Set<Platform>): void {
    // Some hover markdown formats tags like "*@platform* — android".
    // Normalize Unicode dashes so one parser handles "-", "–", and "—".
    const normalized = text.replace(/[–—]/g, '-');
    const platformTags = [...normalized.matchAll(/@platform[*`_\s]*(?:[:\-]\s*)?([^\n\r]+)/gi)];
    for (const match of platformTags) {
      const raw = match[1].toLowerCase();
      const tokens = raw.split(/[^a-z]+/g).filter(Boolean);
      for (const token of tokens) {
        if (token === 'ios' || token === 'android' || token === 'web') {
          target.add(token);
        }
      }
    }

    for (const platform of ['ios', 'android', 'web'] as const) {
      const pattern = PLATFORM_ONLY_PATTERNS[platform];
      if (pattern.test(text)) {
        target.add(platform);
      }
    }
  }

  private clearHoverCacheForDocument(uri: vscode.Uri): void {
    const prefix = `${uri.toString()}:`;
    for (const key of this.hoverCache.keys()) {
      if (key.startsWith(prefix)) {
        this.hoverCache.delete(key);
      }
    }
  }

  private clearScanWindowForDocument(uri: vscode.Uri): void {
    const prefix = uri.toString();
    for (const key of this.lastVisibleScanWindow.keys()) {
      if (key === prefix) {
        this.lastVisibleScanWindow.delete(key);
      }
    }
  }
}

export function activate(context: vscode.ExtensionContext): void {
  new PlatformPropBadgeController(context);
}

export function deactivate(): void {
  // Nothing to do.
}
