/**
 * The seam between the tools and Playwright. Tools only ever see this
 * interface, so tests inject a fake and the Playwright file stays thin.
 */

export interface ElementInfo {
  ref: string
  role: string
  /** Accessible name, truncated by the driver. Page-controlled: untrusted. */
  name: string
  /** The HTML autocomplete token list as written, lowercased. */
  autocomplete?: string
}

export interface PageSnapshot {
  url: string
  title: string
  /** Aria-style outline. Page-controlled text: untrusted. */
  text: string
  elements: ElementInfo[]
}

export type DriverFailure = 'timeout' | 'not_found' | 'unsupported' | 'failed'

/** The only error shape a driver throws; the tools map it to a contract code. */
export class BrowserDriverError extends Error {
  constructor(
    readonly kind: DriverFailure,
    message: string,
  ) {
    super(message)
    this.name = 'BrowserDriverError'
  }
}

export interface ScrollTarget {
  ref?: string
  dx: number
  dy: number
}

export interface DownloadResult {
  path: string
  suggestedName: string
}

export interface ShotRequest {
  path: string
  format: 'png' | 'pdf'
  fullPage: boolean
  ref?: string
}

export interface BrowserDriver {
  /** Launches the persistent agent-only profile. Idempotent. */
  open(profileDir: string): Promise<void>
  currentUrl(): Promise<string>
  goto(url: string): Promise<{ url: string; title: string }>
  snapshot(): Promise<PageSnapshot>
  /** Serialized DOM of the current page. Page-controlled: untrusted. */
  html(): Promise<string>
  /** Null when the ref is not on the live page. */
  describe(ref: string): Promise<ElementInfo | null>
  click(ref: string): Promise<void>
  fill(ref: string, text: string): Promise<void>
  select(ref: string, values: string[]): Promise<string[]>
  hover(ref: string): Promise<void>
  scroll(target: ScrollTarget): Promise<void>
  /** Clicks the ref while intercepting the file chooser it opens. */
  upload(ref: string, files: string[]): Promise<void>
  /** Clicks the ref and saves the download into destDir under a safe name. */
  download(ref: string, destDir: string): Promise<DownloadResult>
  screenshot(request: ShotRequest): Promise<void>
  close(): Promise<void>
}
