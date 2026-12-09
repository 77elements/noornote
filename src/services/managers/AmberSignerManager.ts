/**
 * AmberSignerManager
 * Manages Amber (NIP-55) Android signer connection
 *
 * @purpose Handle Amber-specific login and signing logic separate from core auth
 * @used-by AuthService
 */

import { errMessage } from '../../helpers/errorMessage';
import { AmberSignerService } from '../AmberSignerService';
import { diagLog } from '../DiagnosticLogger';
import { encodeNpub, decodeNip19 } from '../NostrToolsAdapter';
import type { SignableEvent } from '../AuthService';

export interface AmberAuthResult {
  success: boolean;
  npub?: string;
  pubkey?: string;
  error?: string;
}

const AMBER_SESSION_KEY = 'noornote_amber_session';

export class AmberSignerManager {
  private amberService: AmberSignerService;
  private pubkey: string = '';
  /** Short-TTL cache of the plugin's installed-check (PackageManager query). */
  private availabilityCache: { installed: boolean; checkedAt: number } | null =
    null;
  private static readonly AVAILABILITY_TTL_MS = 30_000;

  constructor() {
    this.amberService = AmberSignerService.getInstance();
  }

  async isAvailable(): Promise<boolean> {
    return this.amberService.isAvailable();
  }

  async authenticate(): Promise<AmberAuthResult> {
    try {
      const result = await this.amberService.login();

      if (!result.pubkey) {
        return { success: false, error: 'Amber returned empty pubkey' };
      }

      // Amber returns npub (bech32) by default per NIP-55, not hex
      const raw = result.pubkey.trim();
      let pubkey: string;
      let npub: string;

      if (raw.startsWith('npub1')) {
        // Decode npub bech32 → hex
        const decoded = decodeNip19(raw);
        pubkey = decoded.data as string;
        npub = raw;
      } else {
        // Hex format (fallback) — pad to 64 chars
        pubkey = raw.padStart(64, '0');
        npub = encodeNpub(pubkey);
      }

      if (pubkey.length !== 64) {
        return {
          success: false,
          error: `Invalid pubkey from Amber (length ${pubkey.length})`,
        };
      }

      this.pubkey = pubkey;

      // Save package name + npub for session restore
      localStorage.setItem(
        AMBER_SESSION_KEY,
        JSON.stringify({
          packageName: result.packageName,
          pubkey,
          npub,
        })
      );
      // Fresh login = fresh install knowledge (signer may have reappeared).
      this.availabilityCache = null;

      return { success: true, npub, pubkey };
    } catch (error) {
      console.error('[AmberSignerManager] Login failed:', error);
      const msg = errMessage(error);
      return { success: false, error: msg || 'Amber login failed' };
    }
  }

  restoreSession(): boolean {
    try {
      const stored = localStorage.getItem(AMBER_SESSION_KEY);
      if (!stored) return false;

      // Own session payload (see saveSession): packageName/pubkey/npub
      const session = JSON.parse(stored) as {
        packageName?: string;
        pubkey?: string;
        npub?: string;
      };
      if (session.packageName && session.pubkey) {
        this.amberService.setPackageName(session.packageName);
        this.pubkey = session.pubkey;
        // Restore npub for signing (required by nostr-signer-capacitor-plugin)
        if (session.npub) {
          this.amberService.setNpub(session.npub);
        } else {
          // Legacy session without npub — convert from hex
          const npub = encodeNpub(session.pubkey);
          this.amberService.setNpub(npub);
        }
        return true;
      }
      return false;
    } catch {
      return false;
    }
  }

  /**
   * Guard for EVERY bridge call into the signer plugin. The native plugin
   * launches the signer app via startActivityForResult with a package-pinned
   * intent and does NOT catch ActivityNotFoundException — a missing signer
   * app therefore CRASHED the whole app (GitHub issue "App crash", 2.0.5).
   * Checking here turns that into a clean error + session invalidation.
   */
  private async ensureSignerInstalled(operation: string): Promise<void> {
    const cached = this.availabilityCache;
    const installed =
      cached &&
      Date.now() - cached.checkedAt < AmberSignerManager.AVAILABILITY_TTL_MS
        ? cached.installed
        : await this.refreshAvailability();
    if (installed) return;

    diagLog('system', 'Signer app missing at call time', {
      operation,
      packageName: this.amberService.getPackageName(),
    });
    // The persisted session points at a gone app: invalidate it so the next
    // start lands on the login screen instead of retrying the dead signer.
    this.cleanup();
    throw new Error(
      'Signer app is not installed. Please log in with another method.'
    );
  }

  private async refreshAvailability(): Promise<boolean> {
    const installed = await this.amberService.isAvailable();
    this.availabilityCache = { installed, checkedAt: Date.now() };
    return installed;
  }

  async signEvent(event: SignableEvent): Promise<string> {
    await this.ensureSignerInstalled('signEvent');
    const eventJson = JSON.stringify({
      kind: event.kind,
      content: event.content,
      tags: event.tags,
      created_at: event.created_at,
      pubkey: event.pubkey,
    });

    const result = await this.amberService.signEvent(eventJson, this.pubkey);
    return result.event;
  }

  async nip04Encrypt(
    plaintext: string,
    recipientPubkey: string
  ): Promise<string> {
    await this.ensureSignerInstalled('nip04Encrypt');
    return this.amberService.nip04Encrypt(
      plaintext,
      recipientPubkey,
      this.pubkey
    );
  }

  async nip04Decrypt(
    ciphertext: string,
    senderPubkey: string
  ): Promise<string> {
    await this.ensureSignerInstalled('nip04Decrypt');
    return this.amberService.nip04Decrypt(
      ciphertext,
      senderPubkey,
      this.pubkey
    );
  }

  async nip44Encrypt(
    plaintext: string,
    recipientPubkey: string
  ): Promise<string> {
    await this.ensureSignerInstalled('nip44Encrypt');
    return this.amberService.nip44Encrypt(
      plaintext,
      recipientPubkey,
      this.pubkey
    );
  }

  async nip44Decrypt(
    ciphertext: string,
    senderPubkey: string
  ): Promise<string> {
    await this.ensureSignerInstalled('nip44Decrypt');
    return this.amberService.nip44Decrypt(
      ciphertext,
      senderPubkey,
      this.pubkey
    );
  }

  cleanup(): void {
    localStorage.removeItem(AMBER_SESSION_KEY);
    this.pubkey = '';
    this.availabilityCache = null;
  }

  getPubkey(): string {
    return this.pubkey;
  }
}
