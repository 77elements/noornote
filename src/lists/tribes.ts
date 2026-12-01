/**
 * tribes.ts - ALL tribe logic in ONE file
 *
 * Contains:
 * - Data types
 * - Browser storage (localStorage)
 * - File storage (Desktop)
 * - Relay operations (NIP-51)
 * - TribeManager (UI component for sidebar)
 * - TribeView (view component for timeline)
 * - TribeStorageAdapter (for AutoSyncService)
 *
 * GOAL: Claude can understand and fix tribe bugs without navigating between files.
 */

import type { NostrEvent } from '@nostr-dev-kit/ndk';
import {
  StorageKeys,
  readList,
  writeList,
  deduplicateByPubkey,
  now,
  mergeByKey,
} from './storage';
import { setupGridDragDrop } from '../helpers/gridDragDrop';
import { _, tn } from '../i18n';
import {
  renderListHeader,
  renderListBreadcrumb,
  bindHeaderDropdown,
} from './list-header';
import {
  readJsonFile,
  writeJsonFile,
  uploadJsonFile,
  downloadAsJson,
} from './file';
import {
  fetchEvents,
  publishEvent,
  signEvent,
  encryptContent,
  decryptContent,
  requireAuth,
  getCurrentUserPubkey,
} from './relays';
import { PerAccountLocalStorage } from '../services/PerAccountLocalStorage';
import { SystemLogger } from '../services/SystemLogger';
import { TypedEventBus } from '../core/TypedEventBus';
import { DeletionService } from '../services/DeletionService';
import { diagLog } from '../services/DiagnosticLogger';
import {
  type DeletionRecordConfig,
  publishDeletionChange,
  syncDeletionsIntoLocal,
} from './listDeletionRecord';
import { AuthService } from '../services/AuthService';
import { ToastService } from '../services/ToastService';
import { ModalService } from '../services/ModalService';
import {
  UserProfileService,
  type UserProfile,
} from '../services/UserProfileService';
import { Router } from '../services/Router';
import { encodeNpub } from '../services/NostrToolsAdapter';
import type { ListSyncUiAction } from '../helpers/ListSyncMode';
import { NewFolderModal } from '../components/modals/NewFolderModal';
import { EditFolderModal } from '../components/modals/EditFolderModal';
import {
  FolderCard,
  type FolderData,
} from '../components/bookmarks/FolderCard';
import { UpNavigator } from '../components/bookmarks/UpNavigator';
import {
  SyncConfirmationModal,
  type MovedItemInfo,
} from '../components/modals/SyncConfirmationModal';
import { View } from '../components/views/View';
import { Timeline } from '../components/timeline/Timeline';
import { tribeTimelineConfig } from '../components/timeline/TimelineConfig';
import { PlatformService } from '../services/PlatformService';
import { escapeHtml, escapeHtmlAttr } from '../helpers/escapeHtml';
import { ICON_TRASH_16 } from '../helpers/svgIcons';
import { MoveDropdown } from '../components/ui/MoveDropdown';
import { Tooltip } from '../components/ui/Tooltip';
import { NnDropdown } from '../components/ui/NnDropdown';
import { getTag } from '../helpers/tagUtils';

const logger = SystemLogger.getInstance();

// ============================================================
// SYNC TYPES (inlined from ListSyncManager)
// ============================================================

interface MovedMember {
  browserItem: TribeMember;
  sourceItem: TribeMember;
}

interface SyncDiff {
  added: TribeMember[];
  removed: TribeMember[];
  unchanged: TribeMember[];
  moved: MovedMember[];
}

// ============================================================
// FULL STATE COMPARISON (checks ALL 13 cases from docs/features/lists.md)
// ============================================================

/**
 * Create canonical snapshot of tribe state for comparison.
 * Format: { folders: ["A", "B"], members: { "A": [{pubkey, isPrivate}], "B": [...] } }
 */
interface TribeStateSnapshot {
  folderOrder: string[]; // folder names in order
  membersByFolder: Map<string, { pubkey: string; isPrivate: boolean }[]>; // folder -> members in order
}

function createBrowserSnapshot(): TribeStateSnapshot {
  const folders = getFolders();
  const rootOrder = getRootOrder();
  const assignments = getAssignments();
  const members = getMembers();

  // Build folder order from rootOrder
  const folderOrder: string[] = [];
  for (const item of rootOrder) {
    if (item.type === 'folder') {
      const folder = folders.find(f => f.id === item.id);
      if (folder) folderOrder.push(folder.name);
    }
  }

  // Build members by folder (in order)
  const membersByFolder = new Map<
    string,
    { pubkey: string; isPrivate: boolean }[]
  >();

  for (const folderName of folderOrder) {
    const folderId = `folder_${folderName}`;
    const folderAssignments = assignments
      .filter(a => a.folderId === folderId)
      .sort((a, b) => a.order - b.order);

    const folderMembers: { pubkey: string; isPrivate: boolean }[] = [];
    for (const assignment of folderAssignments) {
      const member = members.find(m => m.id === assignment.memberId);
      if (member) {
        folderMembers.push({
          pubkey: member.pubkey,
          isPrivate: member.isPrivate || false,
        });
      }
    }
    membersByFolder.set(folderName, folderMembers);
  }

  return { folderOrder, membersByFolder };
}

function createRelaySnapshot(
  relayItems: TribeMember[],
  categories: string[] | undefined
): TribeStateSnapshot {
  // Build folder order from categories (skip root "tribes/")
  const folderOrder: string[] = [];
  if (categories) {
    for (const cat of categories) {
      if (cat === 'tribes/' || cat === '') continue;
      const name = cat.startsWith('tribes/') ? cat.substring(7) : cat;
      if (name) folderOrder.push(name);
    }
  }

  // Build members by folder (order from relayItems array order)
  const membersByFolder = new Map<
    string,
    { pubkey: string; isPrivate: boolean }[]
  >();

  // Initialize empty arrays for each folder
  for (const folderName of folderOrder) {
    membersByFolder.set(folderName, []);
  }

  // Add members to their folders (preserving order from relay)
  for (const item of relayItems) {
    const folderName = item.category || '';
    if (!folderName) continue; // Tribes don't allow root items

    const folderMembers = membersByFolder.get(folderName);
    if (folderMembers) {
      folderMembers.push({
        pubkey: item.pubkey,
        isPrivate: item.isPrivate || false,
      });
    }
  }

  return { folderOrder, membersByFolder };
}

function snapshotsAreEqual(
  a: TribeStateSnapshot,
  b: TribeStateSnapshot
): boolean {
  diagLog('lists', 'tribes snapshotsAreEqual comparing', {
    a: {
      folders: a.folderOrder,
      memberCounts: Object.fromEntries(
        [...a.membersByFolder].map(([k, v]) => [k, v.length])
      ),
    },
    b: {
      folders: b.folderOrder,
      memberCounts: Object.fromEntries(
        [...b.membersByFolder].map(([k, v]) => [k, v.length])
      ),
    },
  });
  // Compare folder order
  if (a.folderOrder.length !== b.folderOrder.length) return false;
  for (let i = 0; i < a.folderOrder.length; i++) {
    if (a.folderOrder[i] !== b.folderOrder[i]) return false;
  }

  // Compare members in each folder
  for (const folderName of a.folderOrder) {
    const aMembers = a.membersByFolder.get(folderName) || [];
    const bMembers = b.membersByFolder.get(folderName) || [];

    if (aMembers.length !== bMembers.length) return false;

    for (let i = 0; i < aMembers.length; i++) {
      const am = aMembers[i];
      const bm = bMembers[i];
      if (!am || !bm) return false;
      if (am.pubkey !== bm.pubkey) return false;
      if (am.isPrivate !== bm.isPrivate) return false;
    }
  }

  // Check if b has any folders that a doesn't have
  for (const folderName of b.folderOrder) {
    if (!a.folderOrder.includes(folderName)) {
      diagLog('lists', 'tribes snapshotsAreEqual: b has folder not in a', {
        folderName,
      });
      return false;
    }
  }

  diagLog('lists', 'tribes snapshotsAreEqual: result=true (identical)');
  return true;
}

/**
 * Check if browser and relay states are different (triggers modal if true)
 */
function hasAnyDifference(
  relayItems: TribeMember[],
  categories: string[] | undefined
): boolean {
  const browserSnapshot = createBrowserSnapshot();
  const relaySnapshot = createRelaySnapshot(relayItems, categories);
  const result = !snapshotsAreEqual(browserSnapshot, relaySnapshot);
  diagLog('lists', 'tribes hasAnyDifference', {
    result,
    relayItemCount: relayItems.length,
    categories,
  });
  return result;
}

/**
 * Create snapshot from file data (TribeSetData)
 */
function createFileSnapshot(data: TribeSetData): TribeStateSnapshot {
  const folderOrder: string[] = [];
  const membersByFolder = new Map<
    string,
    { pubkey: string; isPrivate: boolean }[]
  >();

  // Use metadata.setOrder if available, otherwise use set order in file
  const setOrder = data.metadata?.setOrder || data.sets.map(s => s.d);

  for (const category of setOrder) {
    if (category === '') continue; // Skip root (Tribes don't allow root items)

    const set = data.sets.find(s => s.d === category);
    if (!set) continue;

    folderOrder.push(category);

    const members: { pubkey: string; isPrivate: boolean }[] = [];
    for (const m of set.publicMembers) {
      members.push({ pubkey: m.pubkey, isPrivate: false });
    }
    for (const m of set.privateMembers) {
      members.push({ pubkey: m.pubkey, isPrivate: true });
    }
    membersByFolder.set(category, members);
  }

  return { folderOrder, membersByFolder };
}

/**
 * Check if browser and file states are different
 */
function hasAnyDifferenceFromFile(fileData: TribeSetData): boolean {
  const browserSnapshot = createBrowserSnapshot();
  const fileSnapshot = createFileSnapshot(fileData);
  return !snapshotsAreEqual(browserSnapshot, fileSnapshot);
}

interface SyncFromRelaysResult {
  requiresConfirmation: boolean;
  diff: SyncDiff;
  relayItems: TribeMember[];
  relayContentWasEmpty: boolean;
  categoryAssignments?: Map<string, string>;
  categories?: string[];
  relayTimestamp: number;
}

interface SyncFromFileResult {
  requiresConfirmation: boolean;
  diff: SyncDiff;
  fileItems: TribeMember[];
}
const eventBus = TypedEventBus.getInstance();

// ============================================================
// TYPES (exact same format as before - DO NOT CHANGE!)
// ============================================================

/**
 * Tribe member stored in localStorage
 */
export interface TribeMember {
  id: string; // pubkey or pubkey_category
  pubkey: string;
  relay?: string;
  addedAt?: number;
  isPrivate?: boolean;
  category?: string; // tribe name (d-tag value, '' = root)
}

/**
 * Tribe folder (same as generic Folder)
 */
export interface TribeFolder {
  id: string;
  name: string;
  createdAt: number;
}

/**
 * Member-to-folder assignment
 */
export interface MemberAssignment {
  memberId: string;
  folderId: string;
  order: number;
}

/**
 * Root order item (mixed folders and members)
 */
export interface RootOrderItem {
  type: 'folder' | 'member';
  id: string;
}

/**
 * File storage format (TribeSetData)
 */
export interface TribeMemberTag {
  pubkey: string;
  relay?: string;
}

export interface TribeSet {
  kind: 30000;
  d: string; // d-tag value (tribe name, '' = root)
  title: string;
  publicMembers: TribeMemberTag[];
  privateMembers: TribeMemberTag[];
}

export interface TribeSetData {
  version: 1;
  sets: TribeSet[];
  metadata: {
    setOrder: string[];
    lastModified: number;
  };
  lastModified: number;
}

/**
 * Result from fetching tribes from relays
 */
export interface FetchFromRelaysResult {
  items: TribeMember[];
  relayContentWasEmpty: boolean;
  categoryAssignments?: Map<string, string>; // pubkey -> tribeName
  categories?: string[]; // d-tags with "tribes/" prefix
  relayTimestamp: number;
}

interface MemberWithProfile extends TribeMember {
  profile?: UserProfile;
  isPrivate: boolean;
}

// ============================================================
// BROWSER STORAGE (localStorage via PerAccountLocalStorage)
// ============================================================

function getStorage(): PerAccountLocalStorage {
  return PerAccountLocalStorage.getInstance();
}

// ----- Members -----

export function getMembers(): TribeMember[] {
  return readList<TribeMember>(StorageKeys.TRIBES, []);
}

export function setMembers(items: TribeMember[]): void {
  writeList(StorageKeys.TRIBES, deduplicateByPubkey(items));
  eventBus.emit('tribe:updated');
}

export function getMember(pubkey: string): TribeMember | undefined {
  return getMembers().find(m => m.pubkey === pubkey);
}

// ----- Folders -----

export function getFolders(): TribeFolder[] {
  return getStorage().get<TribeFolder[]>(StorageKeys.TRIBE_FOLDERS, []);
}

export function setFolders(folders: TribeFolder[]): void {
  getStorage().set(StorageKeys.TRIBE_FOLDERS, folders);
}

export function getFolder(folderId: string): TribeFolder | undefined {
  return getFolders().find(f => f.id === folderId);
}

export function getFolderByName(name: string): TribeFolder | undefined {
  return getFolders().find(f => f.name === name);
}

// ----- Assignments -----

export function getAssignments(): MemberAssignment[] {
  return getStorage().get<MemberAssignment[]>(
    StorageKeys.TRIBE_MEMBER_ASSIGNMENTS,
    []
  );
}

export function setAssignments(assignments: MemberAssignment[]): void {
  getStorage().set(StorageKeys.TRIBE_MEMBER_ASSIGNMENTS, assignments);
}

export function getMemberFolder(memberId: string): string {
  const assignment = getAssignments().find(a => a.memberId === memberId);
  return assignment?.folderId || '';
}

export function getMembersInFolder(folderId: string): string[] {
  return getAssignments()
    .filter(a => a.folderId === folderId)
    .sort((a, b) => a.order - b.order)
    .map(a => a.memberId);
}

export function getFolderItemCount(folderId: string): number {
  return getAssignments().filter(a => a.folderId === folderId).length;
}

// ----- Root Order -----

export function getRootOrder(): RootOrderItem[] {
  const order = getStorage().get<RootOrderItem[]>(
    StorageKeys.TRIBE_ROOT_ORDER,
    []
  );
  if (order.length === 0) {
    return buildInitialRootOrder();
  }
  return order;
}

export function setRootOrder(order: RootOrderItem[]): void {
  getStorage().set(StorageKeys.TRIBE_ROOT_ORDER, order);
  eventBus.emit('tribe:updated');
}

export function hasRootOrder(): boolean {
  const order = getStorage().get<RootOrderItem[]>(
    StorageKeys.TRIBE_ROOT_ORDER,
    []
  );
  return order.length > 0;
}

export function clearRootOrder(): void {
  getStorage().remove(StorageKeys.TRIBE_ROOT_ORDER);
}

export function clearAssignments(): void {
  getStorage().remove(StorageKeys.TRIBE_MEMBER_ASSIGNMENTS);
}

function buildInitialRootOrder(): RootOrderItem[] {
  const folders = getFolders();
  const rootMemberIds = getMembersInFolder('');

  const order: RootOrderItem[] = [];

  // Add members (newest first)
  const reversedMemberIds = [...rootMemberIds].reverse();
  for (const id of reversedMemberIds) {
    order.push({ type: 'member', id });
  }

  // Add folders
  for (const folder of folders) {
    order.push({ type: 'folder', id: folder.id });
  }

  setRootOrder(order);
  return order;
}

// ============================================================
// FOLDER OPERATIONS
// ============================================================

export function createFolder(name: string): TribeFolder {
  // Clear any prior tombstone for this tribe name — explicit user re-creation
  // re-instates the tribe and must override past delete intent.
  removeTribeTombstone(name);

  const folders = getFolders();
  // Use deterministic ID based on name for consistency across file/relay sync
  const id = `folder_${name}`;
  const folder: TribeFolder = { id, name, createdAt: now() };

  folders.push(folder);
  setFolders(folders);

  // Add to root order
  addToRootOrder('folder', id);
  eventBus.emit('tribe:updated');

  logger.info('Tribes', `Created folder: ${name}`);
  return folder;
}

export function renameFolder(folderId: string, newName: string): void {
  const folders = getFolders();
  const folder = folders.find(f => f.id === folderId);
  if (folder) {
    folder.name = newName;
    setFolders(folders);
    eventBus.emit('tribe:updated');
    logger.info('Tribes', `Renamed folder to: ${newName}`);
  }
}

/**
 * Delete folder and all members in it
 * (Tribes behavior: members are deleted with the tribe, not moved to root)
 */
export function deleteFolder(folderId: string): string[] {
  const memberIds = getMembersInFolder(folderId);

  // Remove assignments for this folder
  const assignments = getAssignments().filter(a => a.folderId !== folderId);
  setAssignments(assignments);

  // Remove folder
  const folders = getFolders().filter(f => f.id !== folderId);
  setFolders(folders);

  // Remove from root order
  removeFromRootOrder('folder', folderId);
  for (const memberId of memberIds) {
    removeFromRootOrder('member', memberId);
  }

  logger.info('Tribes', `Deleted folder with ${memberIds.length} members`);
  return memberIds;
}

// ============================================================
// MEMBER OPERATIONS
// ============================================================

export function addMember(
  pubkey: string,
  isPrivate: boolean,
  category: string,
  folderId?: string
): boolean {
  requireAuth();

  // Tribes: Members must always have a category (tribe name)
  if (!category) {
    throw new Error('Members must be assigned to a tribe');
  }

  const members = getMembers();

  // Check if already in this specific tribe
  if (members.some(m => m.pubkey === pubkey && m.category === category)) {
    return true; // Already exists
  }

  // Check if private tribes feature is enabled
  const canBePrivate = isPrivate && isPrivateTribesEnabled();

  // Create unique ID: pubkey + category
  const uniqueId = category ? `${pubkey}_${category}` : pubkey;

  const member: TribeMember = {
    id: uniqueId,
    pubkey,
    relay: '',
    addedAt: now(),
    isPrivate: canBePrivate,
    category,
  };

  members.push(member);
  setMembers(members);

  // Create folder assignment - folder ID is folder_[name], not just the name
  const targetFolderId = folderId || `folder_${category}`;
  ensureMemberAssignment(uniqueId);
  moveMemberToFolder(uniqueId, targetFolderId);

  logger.info(
    'Tribes',
    `Added ${canBePrivate ? 'private' : 'public'} member: ${pubkey.slice(0, 8)}...`
  );
  return true;
}

export function removeMember(pubkey: string): boolean {
  requireAuth();

  const members = getMembers();

  // Find all items with this pubkey
  const itemsToRemove = members.filter(m => m.pubkey === pubkey);

  // Remove from browser storage
  const updatedMembers = members.filter(m => m.pubkey !== pubkey);
  setMembers(updatedMembers);

  // Remove folder assignments
  for (const item of itemsToRemove) {
    removeMemberAssignment(item.id);
  }

  // Also remove by pubkey prefix (catches orphaned assignments)
  removeMemberAssignmentsByPubkey(pubkey);

  logger.info('Tribes', `Removed member: ${pubkey.slice(0, 8)}...`);
  return true;
}

// ============================================================
// ASSIGNMENT OPERATIONS
// ============================================================

export function ensureMemberAssignment(
  memberId: string,
  explicitOrder?: number
): void {
  const assignments = getAssignments();
  const existing = assignments.find(a => a.memberId === memberId);

  if (!existing) {
    const order =
      explicitOrder !== undefined
        ? explicitOrder
        : assignments
            .filter(a => a.folderId === '')
            .reduce((max, a) => Math.max(max, a.order), -1) + 1;

    assignments.push({ memberId, folderId: '', order });
    setAssignments(assignments);
  }
}

export function removeMemberAssignment(memberId: string): void {
  const assignments = getAssignments().filter(a => a.memberId !== memberId);
  setAssignments(assignments);
}

export function removeMemberAssignmentsByPubkey(pubkey: string): void {
  const assignments = getAssignments().filter(
    a => !a.memberId.startsWith(pubkey)
  );
  setAssignments(assignments);
}

export function moveMemberToFolder(
  memberId: string,
  targetFolderId: string,
  explicitOrder?: number
): void {
  const assignments = getAssignments();
  const existing = assignments.find(a => a.memberId === memberId);

  if (existing) {
    const oldFolderId = existing.folderId;
    existing.folderId = targetFolderId;

    if (explicitOrder !== undefined) {
      existing.order = explicitOrder;
    } else {
      const maxOrder = assignments
        .filter(a => a.folderId === targetFolderId && a.memberId !== memberId)
        .reduce((max, a) => Math.max(max, a.order), -1);
      existing.order = maxOrder + 1;
    }

    setAssignments(assignments);
    reorderItemsInFolder(oldFolderId);
  } else {
    const order =
      explicitOrder !== undefined
        ? explicitOrder
        : assignments
            .filter(a => a.folderId === targetFolderId)
            .reduce((max, a) => Math.max(max, a.order), -1) + 1;

    assignments.push({ memberId, folderId: targetFolderId, order });
    setAssignments(assignments);
  }
}

export function moveItemToPosition(memberId: string, newOrder: number): void {
  const assignments = getAssignments();
  const item = assignments.find(a => a.memberId === memberId);
  if (!item) return;

  const folderId = item.folderId;
  const itemsInFolder = assignments
    .filter(a => a.folderId === folderId)
    .sort((a, b) => a.order - b.order);

  const currentIndex = itemsInFolder.findIndex(a => a.memberId === memberId);
  if (currentIndex === -1) return;

  itemsInFolder.splice(currentIndex, 1);
  const insertIndex = Math.min(newOrder, itemsInFolder.length);
  itemsInFolder.splice(insertIndex, 0, item);

  itemsInFolder.forEach((a, index) => {
    a.order = index;
  });
  setAssignments(assignments);
}

function reorderItemsInFolder(folderId: string): void {
  const assignments = getAssignments();
  const itemsInFolder = assignments
    .filter(a => a.folderId === folderId)
    .sort((a, b) => a.order - b.order);

  itemsInFolder.forEach((item, index) => {
    item.order = index;
  });
  setAssignments(assignments);
}

// ============================================================
// ROOT ORDER OPERATIONS
// ============================================================

export function addToRootOrder(type: 'folder' | 'member', id: string): void {
  const order = getRootOrder();
  if (!order.some(item => item.type === type && item.id === id)) {
    order.unshift({ type, id }); // Add at beginning
    setRootOrder(order);
  }
}

export function removeFromRootOrder(
  type: 'folder' | 'member',
  id: string
): void {
  const order = getRootOrder().filter(
    item => !(item.type === type && item.id === id)
  );
  setRootOrder(order);
}

export function moveInRootOrder(
  type: 'folder' | 'member',
  id: string,
  newIndex: number
): void {
  const order = getRootOrder();
  const currentIndex = order.findIndex(
    item => item.type === type && item.id === id
  );
  if (currentIndex === -1) return;

  const [item] = order.splice(currentIndex, 1);
  if (!item) return;

  const insertIndex = Math.min(newIndex, order.length);
  order.splice(insertIndex, 0, item);
  setRootOrder(order);
}

// ============================================================
// UTILITY FUNCTIONS
// ============================================================

/**
 * Extract pubkey from member ID (handles "pubkey" or "pubkey_category" format)
 */
export function extractPubkeyFromMemberId(memberId: string): string {
  const underscoreIndex = memberId.indexOf('_');
  if (underscoreIndex === 64) {
    return memberId.substring(0, 64);
  }
  return memberId;
}

/**
 * Get member pubkeys in a folder (extracts pure pubkeys)
 */
export function getMemberPubkeysInFolder(folderId: string): string[] {
  const memberIds = getMembersInFolder(folderId);
  return memberIds.map(extractPubkeyFromMemberId);
}

/**
 * Get folders sorted by root order
 */
export function getFoldersInRootOrder(): TribeFolder[] {
  const allFolders = getFolders();
  const rootOrder = getRootOrder();

  const folderOrder = rootOrder
    .filter(item => item.type === 'folder')
    .map(item => item.id);

  return folderOrder
    .map(id => allFolders.find(f => f.id === id))
    .filter((f): f is TribeFolder => f !== undefined);
}

/**
 * Check if private tribes feature is enabled
 */
export function isPrivateTribesEnabled(): boolean {
  return getStorage().get<boolean>(StorageKeys.PRIVATE_TRIBES_ENABLED, false);
}

/**
 * Set private tribes feature flag
 */
export function setPrivateTribesEnabled(enabled: boolean): void {
  getStorage().set(StorageKeys.PRIVATE_TRIBES_ENABLED, enabled);
}

// ============================================================
// FILE STORAGE (Desktop)
// ============================================================

const TRIBES_FILE = 'tribes.json';

function createEmptyTribeSetData(): TribeSetData {
  const timestamp = now();
  return {
    version: 1,
    sets: [
      {
        kind: 30000,
        d: '',
        title: '',
        publicMembers: [],
        privateMembers: [],
      },
    ],
    metadata: {
      setOrder: [''],
      lastModified: timestamp,
    },
    lastModified: timestamp,
  };
}

export async function readFromFile(): Promise<TribeSetData> {
  return readJsonFile<TribeSetData>(TRIBES_FILE, createEmptyTribeSetData());
}

export async function writeToFile(data: TribeSetData): Promise<void> {
  data.lastModified = now();
  data.metadata.lastModified = now();
  await writeJsonFile(TRIBES_FILE, data);
}

/**
 * Save current browser state to file
 */
export async function saveToFile(): Promise<void> {
  const setData = buildSetDataFromBrowser();
  await writeToFile(setData);
  logger.info('Tribes', `Saved to file: ${setData.sets.length} sets`);
}

/**
 * Restore from file to browser storage
 * Protection: Won't overwrite browser data with empty file
 */
export async function restoreFromFile(): Promise<void> {
  const data = await readFromFile();
  const { members, folders, assignments, rootOrder } = extractFromSetData(data);

  // Protection: Don't overwrite browser data with empty file
  if (members.length === 0) {
    const browserMembers = getMembers();
    if (browserMembers.length > 0) {
      logger.warn(
        'Tribes',
        `Restore aborted: file empty but browser has ${browserMembers.length} members`
      );
      throw new Error(
        _('File is empty. Use "Sync from Relays" to restore your tribes.')
      );
    }
  }

  setMembers(members);
  setFolders(folders);
  setAssignments(assignments);
  setRootOrder(rootOrder);

  logger.info('Tribes', `Restored from file: ${members.length} members`);
}

/**
 * Restore ONLY folder structure from file (folders, assignments, rootOrder)
 * Does NOT touch members - used by ListSyncManager before member diff comparison
 */
export async function restoreFolderDataOnly(): Promise<void> {
  const data = await readFromFile();
  const { folders, assignments, rootOrder } = extractFromSetData(data);

  setFolders(folders);
  setAssignments(assignments);
  setRootOrder(rootOrder);

  logger.info(
    'Tribes',
    `Restored folder structure from file: ${folders.length} folders`
  );
}

/**
 * Get all members from file (for RestoreListsService)
 */
export async function getFileMembers(): Promise<TribeMember[]> {
  const data = await readFromFile();
  const { members } = extractFromSetData(data);
  return members;
}

/**
 * Apply relay fetch result to browser storage
 * Creates folders and assignments based on member categories
 */
export function applyRelayFetchResult(
  members: TribeMember[],
  _categoryAssignments: Map<string, string> | undefined,
  categories: string[] | undefined
): void {
  diagLog('lists', 'tribes applyRelayFetchResult inputs', {
    memberCount: members.length,
    members: members.map(m => ({
      pubkey: m.pubkey.slice(0, 8),
      category: m.category,
      isPrivate: m.isPrivate,
    })),
    categories,
  });
  // Build folders from categories (skip empty/root category)
  const newFolders: TribeFolder[] = [];
  const folderNameToId = new Map<string, string>();

  const skippedTombstoned: string[] = [];
  if (categories) {
    for (const dTag of categories) {
      // Skip root category (tribes/ or empty)
      if (dTag === 'tribes/' || dTag === '') continue;

      // Extract tribe name from d-tag (remove "tribes/" prefix if present)
      const tribeName = dTag.startsWith('tribes/') ? dTag.substring(7) : dTag;
      if (!tribeName) continue;

      // Defense in depth: never re-instate a tombstoned tribe in the local state.
      if (isTribeTombstoned(tribeName)) {
        skippedTombstoned.push(tribeName);
        continue;
      }

      // Create folder (use deterministic ID based on name for consistency with extractFromSetData)
      const folderId = `folder_${tribeName}`;
      newFolders.push({
        id: folderId,
        name: tribeName,
        createdAt: now(),
      });
      folderNameToId.set(tribeName, folderId);
    }
  }

  if (skippedTombstoned.length > 0) {
    diagLog(
      'lists',
      'tribes applyRelayFetchResult: suppressed tombstoned categories',
      { skipped: skippedTombstoned }
    );
  }

  // Build assignments from member categories
  const newAssignments: MemberAssignment[] = [];
  const newRootOrder: RootOrderItem[] = [];

  // Add folders to root order first
  for (const folder of newFolders) {
    newRootOrder.push({ type: 'folder', id: folder.id });
  }

  // Assign members to their folders
  for (const member of members) {
    const tribeName = member.category || '';
    const folderId = folderNameToId.get(tribeName);

    if (folderId) {
      // Member belongs to a folder
      newAssignments.push({
        memberId: member.id,
        folderId,
        order: newAssignments.filter(a => a.folderId === folderId).length,
      });
    }
    // Note: In Tribes, members without a folder assignment are NOT added to root
    // (unlike Bookmarks where items can exist in root)
  }

  // Set folder structure only (NOT members - that's done by applySyncFromRelays)
  setFolders(newFolders);
  setAssignments(newAssignments);
  setRootOrder(newRootOrder);

  logger.info(
    'Tribes',
    `Applied folder structure: ${newFolders.length} folders`
  );
  // Note: Caller is responsible for emitting tribe:updated if needed
}

/**
 * Add folder assignments for NEW members only (onKeep / auto-merge).
 * Does NOT touch existing browser folder structure — only adds assignments for newly added members.
 */
export function addNewMembersToFolders(newMembers: TribeMember[]): void {
  diagLog('lists', 'tribes addNewMembersToFolders', {
    newMemberCount: newMembers.length,
    newMembers: newMembers.map(m => ({
      pubkey: m.pubkey.slice(0, 8),
      category: m.category,
    })),
  });
  if (newMembers.length === 0) return;

  const existingFolders = getFolders();
  const existingAssignments = getAssignments();
  const existingRootOrder = getRootOrder();

  const folderNameToId = new Map<string, string>();
  for (const f of existingFolders) {
    folderNameToId.set(f.name, f.id);
  }

  const addedFolders: TribeFolder[] = [];
  const addedAssignments: MemberAssignment[] = [];
  const addedRootOrderItems: RootOrderItem[] = [];

  for (const member of newMembers) {
    const tribeName = member.category || '';
    if (!tribeName) continue;

    // Defense in depth: skip members belonging to a tombstoned tribe — unlike
    // bookmarks, tribes members cannot live at root, so the member is dropped
    // entirely (consistent with deleteFolderUI deleting all members).
    if (isTribeTombstoned(tribeName)) continue;

    // Create folder if it doesn't exist yet
    let folderId = folderNameToId.get(tribeName);
    if (!folderId) {
      folderId = `folder_${tribeName}`;
      const newFolder: TribeFolder = {
        id: folderId,
        name: tribeName,
        createdAt: now(),
      };
      addedFolders.push(newFolder);
      addedRootOrderItems.push({ type: 'folder', id: folderId });
      folderNameToId.set(tribeName, folderId);
    }

    // Add assignment if not already assigned
    const alreadyAssigned = existingAssignments.some(
      a => a.memberId === member.id
    );
    if (!alreadyAssigned) {
      const orderInFolder = [
        ...existingAssignments,
        ...addedAssignments,
      ].filter(a => a.folderId === folderId).length;
      addedAssignments.push({
        memberId: member.id,
        folderId: folderId!,
        order: orderInFolder,
      });
    }
  }

  if (addedFolders.length > 0) {
    setFolders([...existingFolders, ...addedFolders]);
  }
  if (addedAssignments.length > 0) {
    setAssignments([...existingAssignments, ...addedAssignments]);
  }
  if (addedRootOrderItems.length > 0) {
    setRootOrder([...existingRootOrder, ...addedRootOrderItems]);
  }

  logger.info(
    'Tribes',
    `Added folder assignments for ${addedAssignments.length} new members, ${addedFolders.length} new folders`
  );
}

/**
 * Merge relay folder structure while preserving browser-only members' assignments (onMerge).
 * Applies relay folder structure as base, then re-adds any browser-only members that would be lost.
 */
export function mergeRelayFolderStructurePreservingBrowserOnly(
  relayMembers: TribeMember[],
  categories: string[] | undefined,
  browserOnlyMembers: TribeMember[]
): void {
  diagLog('lists', 'tribes mergeRelayFolderStructurePreservingBrowserOnly', {
    relayMemberCount: relayMembers.length,
    categories,
    browserOnlyCount: browserOnlyMembers.length,
    browserOnlyPubkeys: browserOnlyMembers.map(m => m.pubkey.slice(0, 8)),
  });
  // Snapshot browser assignments for browser-only members BEFORE overwriting
  const existingAssignments = getAssignments();
  const existingFolders = getFolders();

  // Map browser-only member IDs → their current folder assignment
  const browserOnlyAssignments = new Map<
    string,
    { folderId: string; folderName: string }
  >();
  const browserOnlyIds = new Set(browserOnlyMembers.map(m => m.id));
  for (const assignment of existingAssignments) {
    if (browserOnlyIds.has(assignment.memberId)) {
      const folder = existingFolders.find(f => f.id === assignment.folderId);
      if (folder) {
        browserOnlyAssignments.set(assignment.memberId, {
          folderId: assignment.folderId,
          folderName: folder.name,
        });
      }
    }
  }

  // Apply relay folder structure (this overwrites everything)
  applyRelayFetchResult(relayMembers, undefined, categories);

  // Now re-add browser-only members' folder assignments
  if (browserOnlyAssignments.size === 0) return;

  const newFolders = getFolders();
  const newAssignments = getAssignments();
  const newRootOrder = getRootOrder();

  const folderNameToId = new Map<string, string>();
  for (const f of newFolders) {
    folderNameToId.set(f.name, f.id);
  }

  const extraFolders: TribeFolder[] = [];
  const extraAssignments: MemberAssignment[] = [];
  const extraRootOrder: RootOrderItem[] = [];

  for (const [memberId, info] of browserOnlyAssignments) {
    let folderId = folderNameToId.get(info.folderName);
    if (!folderId) {
      // Folder doesn't exist in relay data — recreate it
      folderId = info.folderId;
      extraFolders.push({
        id: folderId,
        name: info.folderName,
        createdAt: now(),
      });
      extraRootOrder.push({ type: 'folder', id: folderId });
      folderNameToId.set(info.folderName, folderId);
    }

    const orderInFolder = [...newAssignments, ...extraAssignments].filter(
      a => a.folderId === folderId
    ).length;
    extraAssignments.push({
      memberId,
      folderId: folderId!,
      order: orderInFolder,
    });
  }

  if (extraFolders.length > 0) {
    setFolders([...newFolders, ...extraFolders]);
  }
  if (extraAssignments.length > 0) {
    setAssignments([...newAssignments, ...extraAssignments]);
  }
  if (extraRootOrder.length > 0) {
    setRootOrder([...newRootOrder, ...extraRootOrder]);
  }

  logger.info(
    'Tribes',
    `Merged relay folders, preserved ${extraAssignments.length} browser-only member assignments`
  );
}

/**
 * Build TribeSetData from current browser state
 */
function buildSetDataFromBrowser(): TribeSetData {
  const allMembers = getMembers();
  const folders = getFolders();

  // Build item lookup map
  const itemMap = new Map<string, TribeMember>();
  for (const item of allMembers) {
    itemMap.set(item.id, item);
  }

  // Create sets map
  const setsMap = new Map<string, TribeSet>();

  // Initialize root set
  setsMap.set('', {
    kind: 30000,
    d: '',
    title: '',
    publicMembers: [],
    privateMembers: [],
  });

  // Create sets for each folder
  for (const folder of folders) {
    setsMap.set(folder.name, {
      kind: 30000,
      d: folder.name,
      title: folder.name,
      publicMembers: [],
      privateMembers: [],
    });
  }

  // Track assigned items
  const assignedIds = new Set<string>();

  function addMemberToSet(set: TribeSet, item: TribeMember): void {
    const tag: TribeMemberTag = { pubkey: item.pubkey };
    if (item.relay) tag.relay = item.relay;

    const targetArray = item.isPrivate ? set.privateMembers : set.publicMembers;
    targetArray.push(tag);
  }

  // Process folders in order
  for (const folder of folders) {
    const set = setsMap.get(folder.name);
    if (!set) continue;
    const memberIds = getMembersInFolder(folder.id);

    for (const memberId of memberIds) {
      const item = itemMap.get(memberId);
      if (item) {
        addMemberToSet(set, item);
        assignedIds.add(memberId);
      }
    }
  }

  // Tribes: Root members are NOT allowed - skip them (log warning if any exist)
  const rootMemberIds = getMembersInFolder('');
  if (rootMemberIds.length > 0) {
    logger.warn(
      'Tribes',
      `Skipping ${rootMemberIds.length} root members (not allowed in tribes)`
    );
  }

  // Tribes: Orphaned items are NOT allowed - skip them (log warning if any exist)
  const orphanedItems = allMembers.filter(item => !assignedIds.has(item.id));
  if (orphanedItems.length > 0) {
    logger.warn(
      'Tribes',
      `Skipping ${orphanedItems.length} orphaned members (not allowed in tribes)`
    );
    console.debug(
      `[Tribes] ORPHANED MEMBERS (will NOT be published):`,
      orphanedItems.map(m => ({
        id: m.id,
        pubkey: m.pubkey.slice(0, 8),
        category: m.category,
      }))
    );
    console.debug(
      `[Tribes] All folder IDs:`,
      folders.map(f => f.id)
    );
    console.debug(
      `[Tribes] All assignments:`,
      getAssignments().map(a => ({
        memberId: a.memberId.slice(0, 20),
        folderId: a.folderId,
      }))
    );
  }

  // Build setOrder from rootOrder (respects user's custom folder order)
  const rootOrder = getRootOrder();
  const orderedFolderNames = rootOrder
    .filter(item => item.type === 'folder')
    .map(item => {
      const folder = folders.find(f => f.id === item.id);
      return folder?.name;
    })
    .filter((name): name is string => !!name);

  // Add any folders not in rootOrder (shouldn't happen, but be safe)
  for (const folder of folders) {
    if (!orderedFolderNames.includes(folder.name)) {
      orderedFolderNames.push(folder.name);
    }
  }

  const setOrder = ['', ...orderedFolderNames];

  return {
    version: 1,
    sets: Array.from(setsMap.values()),
    metadata: {
      setOrder,
      lastModified: now(),
    },
    lastModified: now(),
  };
}

/**
 * Extract browser data from TribeSetData
 */
function extractFromSetData(data: TribeSetData): {
  members: TribeMember[];
  folders: TribeFolder[];
  assignments: MemberAssignment[];
  rootOrder: RootOrderItem[];
} {
  const members: TribeMember[] = [];
  const folders: TribeFolder[] = [];
  const assignments: MemberAssignment[] = [];
  const rootOrder: RootOrderItem[] = [];

  const timestamp = data.metadata?.lastModified || data.lastModified || now();

  for (const set of data.sets) {
    const category = set.d;

    // Tribes: Skip root set (members must always be in a tribe)
    if (category === '') {
      continue;
    }

    const folderId = `folder_${category}`;
    folders.push({ id: folderId, name: category, createdAt: timestamp });
    rootOrder.push({ type: 'folder', id: folderId });

    // Process all members (public and private)
    let itemOrder = 0;
    const allMemberTags = [
      ...set.publicMembers.map(tag => ({ ...tag, isPrivate: false })),
      ...set.privateMembers.map(tag => ({ ...tag, isPrivate: true })),
    ];

    for (const tag of allMemberTags) {
      const uniqueId = `${tag.pubkey}_${category}`;
      const member: TribeMember = {
        id: uniqueId,
        pubkey: tag.pubkey,
        addedAt: timestamp,
        isPrivate: tag.isPrivate,
        category,
      };
      if (tag.relay) member.relay = tag.relay;
      members.push(member);

      assignments.push({ memberId: uniqueId, folderId, order: itemOrder++ });
    }
  }

  return { members, folders, assignments, rootOrder };
}

// ============================================================
// RELAY OPERATIONS
// ============================================================

/**
 * Fetch tribes from relays
 */
export async function fetchFromRelays(): Promise<FetchFromRelaysResult> {
  const pubkey = getCurrentUserPubkey();
  if (!pubkey) {
    return { items: [], relayContentWasEmpty: true, relayTimestamp: 0 };
  }

  try {
    // Fetch all kind:30000 events (skipCache=true to get fresh data for sync)
    const events = await fetchEvents(
      [
        {
          authors: [pubkey],
          kinds: [30000],
          limit: 100,
        },
      ],
      10000,
      true
    );

    // Fetch deletion events (kind:5) - also skip cache
    const deletionEvents = await fetchEvents(
      [
        {
          authors: [pubkey],
          kinds: [5],
        },
      ],
      5000,
      true
    );

    // Extract deleted coordinates with timestamps
    const deletedCoordinates = new Map<string, number>();
    for (const delEvent of deletionEvents) {
      for (const tag of delEvent.tags) {
        if (tag[0] === 'a' && tag[1]?.startsWith('30000:')) {
          const coord = tag[1];
          const existing = deletedCoordinates.get(coord);
          if (!existing || delEvent.created_at > existing) {
            deletedCoordinates.set(coord, delEvent.created_at);
          }
        }
      }
    }

    if (events.length === 0 && deletedCoordinates.size === 0) {
      logger.info('Tribes', 'No tribe sets found on relays');
      return { items: [], relayContentWasEmpty: true, relayTimestamp: 0 };
    }

    // Pull the shared cross-device deletion record into the local tombstone map
    // BEFORE filtering, so deletions made on the user's other devices suppress here
    // too (mirrors fetchBookmarksFromRelays). Cross-device "deleted stays deleted".
    await syncTribeDeletionsIntoLocal(pubkey);

    // Deduplicate by d-tag (keep newest per tribe)
    const eventsByDTag = new Map<string, NostrEvent>();
    const tombstonedSkipped: string[] = [];

    for (const event of events) {
      const dTag = getTag(event.tags, 'd');

      // Only process events with "tribes/" prefix
      if (!dTag.startsWith('tribes/')) continue;

      // (1) Client-side tombstone filter (Schritt 2, 2026-05-11): tribe names
      // are stored without the "tribes/" prefix in the tombstone map.
      const tribeName = dTag.substring(7);
      if (tribeName && isTribeTombstoned(tribeName)) {
        tombstonedSkipped.push(tribeName);
        continue;
      }

      // (2) NIP-09 created_at-based suppression
      const coordinate = `30000:${pubkey}:${dTag}`;
      const deletionTimestamp = deletedCoordinates.get(coordinate);
      if (
        deletionTimestamp !== undefined &&
        event.created_at < deletionTimestamp
      ) {
        continue;
      }

      const existing = eventsByDTag.get(dTag);
      if (!existing || event.created_at > existing.created_at) {
        eventsByDTag.set(dTag, event);
      }
    }

    if (tombstonedSkipped.length > 0) {
      diagLog('lists', 'tribes fetchFromRelays: suppressed by tombstone', {
        count: tombstonedSkipped.length,
        tribeNames: tombstonedSkipped,
      });
      logger.info(
        'Tribes',
        `Suppressed ${tombstonedSkipped.length} tombstoned tribe(s) from relay fetch: ${tombstonedSkipped.join(', ')}`
      );
    }

    if (eventsByDTag.size === 0) {
      logger.info('Tribes', 'No tribe sets after filtering');
      return { items: [], relayContentWasEmpty: true, relayTimestamp: 0 };
    }

    // Fetch folder order metadata (NIP-78)
    const orderEvents = await fetchEvents(
      [
        {
          authors: [pubkey],
          kinds: [30078],
          '#d': ['noornote:tribe-folders-order'],
        },
      ],
      5000
    );

    let folderOrder: string[] = [];
    if (orderEvents.length > 0) {
      const sortedOrderEvents = orderEvents.sort(
        (a, b) => b.created_at - a.created_at
      );
      const orderEvent = sortedOrderEvents[0];
      if (orderEvent) {
        folderOrder = orderEvent.tags
          .filter(t => t[0] === 'a' && t[1]?.startsWith('30000:'))
          .map(t => {
            const parts = t[1]?.split(':') || [];
            const dTag = parts[2] || '';
            return dTag.startsWith('tribes/') ? dTag.substring(7) : dTag;
          })
          .filter(d => d !== '');
      }
    }

    // Build categories array
    const categories: string[] = ['tribes/'];

    if (folderOrder.length > 0) {
      for (const tribeName of folderOrder) {
        const dTag = `tribes/${tribeName}`;
        if (eventsByDTag.has(dTag)) {
          categories.push(dTag);
        }
      }
      // Add any not in metadata
      for (const dTag of eventsByDTag.keys()) {
        if (dTag !== 'tribes/' && !categories.includes(dTag)) {
          categories.push(dTag);
        }
      }
    } else {
      // Alphabetical fallback
      const sortedDTags = Array.from(eventsByDTag.keys())
        .filter(d => d !== 'tribes/')
        .sort();
      categories.push(...sortedDTags);
    }

    const allItems: TribeMember[] = [];
    const categoryAssignments = new Map<string, string>();

    for (const dTag of categories) {
      const event = eventsByDTag.get(dTag);
      if (!event) continue;

      const tribeName = dTag === 'tribes/' ? '' : dTag.substring(7);
      const hasContent = event.content && event.content.trim() !== '';

      // Extract public members from p-tags
      const publicItems = tagsToMembers(event.tags, event.created_at);
      for (const item of publicItems) {
        item.isPrivate = false;
        item.category = tribeName;
        categoryAssignments.set(item.pubkey, tribeName);
      }

      // Extract private members
      let privateItems: TribeMember[] = [];
      if (hasContent) {
        try {
          privateItems = await decryptPrivateMembers(event.content, pubkey);
          for (const item of privateItems) {
            item.isPrivate = true;
            item.category = tribeName;
            categoryAssignments.set(item.pubkey, tribeName);
          }
        } catch (error) {
          logger.error(
            'Tribes',
            `Failed to decrypt private members: ${String(error)}`
          );
        }
      }

      allItems.push(...publicItems, ...privateItems);
      logger.info(
        'Tribes',
        `Fetched tribe "${tribeName || 'root'}": ${publicItems.length} public + ${privateItems.length} private`
      );
    }

    // Deduplicate by pubkey
    const itemMap = new Map<string, TribeMember>();
    for (const item of allItems) {
      itemMap.set(item.pubkey, item);
    }

    const finalItems = Array.from(itemMap.values());
    diagLog('lists', 'tribes fetchFromRelays result', {
      itemCount: finalItems.length,
      items: finalItems.map(i => ({
        pubkey: i.pubkey.slice(0, 8),
        category: i.category,
        isPrivate: i.isPrivate,
      })),
      categories,
      categoryAssignmentCount: categoryAssignments.size,
    });

    // Compute relay timestamp: MAX created_at across all tribe events
    let maxEventTimestamp = 0;
    for (const event of eventsByDTag.values()) {
      if (event.created_at > maxEventTimestamp)
        maxEventTimestamp = event.created_at;
    }

    // RESURRECTION DETECTION (logging only, no behavior change) — see docs/features/lists.md "Folder-Resurrection"
    const browserFolderNames = new Set(getFolders().map(f => f.name));
    const relayFolderNames = categories
      .filter(c => c !== 'tribes/' && c !== '')
      .map(c => (c.startsWith('tribes/') ? c.substring(7) : c));
    const resurrectionCandidates = relayFolderNames.filter(
      name => !browserFolderNames.has(name)
    );
    if (resurrectionCandidates.length > 0 && browserFolderNames.size > 0) {
      console.debug(
        '[Lists] Possible folder resurrection in tribes — relay returned folders not present in local browser state',
        {
          resurrectionCandidates,
          browserFolders: [...browserFolderNames],
          relayFolders: relayFolderNames,
          eventCreatedAt: maxEventTimestamp,
        }
      );
      diagLog('lists', 'tribes RESURRECTION CANDIDATE in fetchFromRelays', {
        resurrectionCandidates,
        browserFolders: [...browserFolderNames],
        relayFolders: relayFolderNames,
        eventCreatedAt: maxEventTimestamp,
      });
    }

    return {
      items: finalItems,
      relayContentWasEmpty: false,
      categoryAssignments,
      categories,
      relayTimestamp: maxEventTimestamp,
    };
  } catch (error) {
    logger.error('Tribes', `Failed to fetch from relays: ${String(error)}`);
    return { items: [], relayContentWasEmpty: true, relayTimestamp: 0 };
  }
}

// ============================================================
// Client-side tombstones for deleted tribes (folder = tribe).
// Mirrors the bookmark tombstone mechanism. Names are stored WITHOUT the
// "tribes/" d-tag prefix — callers strip the prefix before checking.
// See docs/features/lists.md "Folder-Resurrection".
// ============================================================

function getTribeTombstones(): Record<string, number> {
  return PerAccountLocalStorage.getInstance().get<Record<string, number>>(
    StorageKeys.TRIBE_TOMBSTONES,
    {}
  );
}

function setTribeTombstones(map: Record<string, number>): void {
  PerAccountLocalStorage.getInstance().set(StorageKeys.TRIBE_TOMBSTONES, map);
}

export function isTribeTombstoned(tribeName: string): boolean {
  if (!tribeName) return false;
  return tribeName in getTribeTombstones();
}

export function addTribeTombstone(tribeName: string): void {
  if (!tribeName) return;
  const map = getTribeTombstones();
  map[tribeName] = Math.floor(Date.now() / 1000);
  setTribeTombstones(map);
  diagLog('lists', 'addTribeTombstone', {
    tribeName,
    total: Object.keys(map).length,
  });
  // Mirror into the shared, durable deletion record so the delete propagates
  // to the user's other devices (best-effort, never blocks the local mutation).
  publishTribeDeletionChange(tribeName, true);
}

export function removeTribeTombstone(tribeName: string): void {
  if (!tribeName) return;
  const map = getTribeTombstones();
  if (!(tribeName in map)) return;
  delete map[tribeName];
  setTribeTombstones(map);
  diagLog('lists', 'removeTribeTombstone', {
    tribeName,
    remaining: Object.keys(map).length,
  });
  // Mirror the revival (explicit re-creation) so it overrides the deletion on
  // every device. Only fires when an actual tombstone was cleared (guard above).
  publishTribeDeletionChange(tribeName, false);
}

// Shared cross-device deletion record (NIP-78 kind:30078) — see src/lists/listDeletionRecord.ts.
// Binds the shared implementation to the tribe tombstone map, identical to the bookmark
// binding so both lists behave the same. The thin wrappers keep call-site names local.
const TRIBE_DELETION_CONFIG: DeletionRecordConfig = {
  dTag: 'noornote:tribe-deletions',
  alt: _('NoorNote deleted tribes'),
  logLabel: 'tribe-deletions',
  getLocalTombstones: getTribeTombstones,
  setLocalTombstones: setTribeTombstones,
};

/** Fire-and-forget mirror of a local tombstone add/remove into the shared record. */
function publishTribeDeletionChange(tribeName: string, deleted: boolean): void {
  publishDeletionChange(TRIBE_DELETION_CONFIG, tribeName, deleted);
}

/** Pull the shared deletion record into the local tombstone map (before the fetch filter). */
function syncTribeDeletionsIntoLocal(pubkey: string): Promise<void> {
  return syncDeletionsIntoLocal(TRIBE_DELETION_CONFIG, pubkey);
}

/**
 * Publish tribes to relays
 */
export async function publishToRelays(): Promise<void> {
  const user = requireAuth();
  const setData = buildSetDataFromBrowser();

  // Tombstone filter: never publish a tribe set whose name is in the local
  // tombstone map. This catches stale-state publishes (browser still has the
  // tribe in setData because some apply path put it back) BEFORE they hit the
  // relay and resurrect under a newer timestamp.
  // Removed (2026-05-11): the prior "relay − local = delete" path that fetched
  // the relay state and published kind:5 for tribes missing locally. With
  // explicit user deletes already covered by eager kind:5 in deleteFolderUI,
  // that conditional path is redundant and high-risk (cross-device stale state
  // could trigger spurious mass-deletions, see Bug 1 fix in bookmarks.ts).
  const skippedTombstoned: string[] = [];
  const filteredSets = setData.sets.filter(set => {
    if (set.d === '') return true; // root always publishes
    if (isTribeTombstoned(set.d)) {
      skippedTombstoned.push(set.d);
      return false;
    }
    return true;
  });

  if (skippedTombstoned.length > 0) {
    diagLog(
      'lists',
      'tribes publishToRelays: skipped sets due to client-side tombstone',
      { skipped: skippedTombstoned }
    );
    logger.warn(
      'Tribes',
      `Skipped ${skippedTombstoned.length} tombstoned tribe set(s): ${skippedTombstoned.join(', ')}`
    );
  }

  const totalMembers = filteredSets.reduce(
    (sum, s) => sum + s.publicMembers.length + s.privateMembers.length,
    0
  );
  diagLog('lists', 'tribes publishToRelays', {
    setCount: filteredSets.length,
    totalMembers,
    sets: filteredSets.map(s => ({
      d: s.d,
      publicCount: s.publicMembers.length,
      privateCount: s.privateMembers.length,
      publicPubkeys: s.publicMembers.map(p => p.pubkey.slice(0, 8)),
    })),
  });
  logger.info(
    'Tribes',
    `Publishing: ${filteredSets.length} sets, ${totalMembers} total members`
  );
  console.debug(
    `[Tribes] publishToRelays: ${filteredSets.length} sets, ${totalMembers} members`,
    filteredSets.map(s => ({
      d: s.d,
      pub: s.publicMembers.length,
      priv: s.privateMembers.length,
    }))
  );

  // Publish each tribe
  let totalPublished = 0;

  for (const set of filteredSets) {
    // Skip empty sets (except root)
    if (
      set.publicMembers.length === 0 &&
      set.privateMembers.length === 0 &&
      set.d !== ''
    ) {
      continue;
    }

    const dTagForRelay = set.d === '' ? 'tribes/' : `tribes/${set.d}`;

    // Build tags
    const { isClientTagEnabled } = await import('../helpers/clientTagSetting');
    const tags: string[][] = [
      ['d', dTagForRelay],
      ['title', set.title || set.d],
    ];
    if (isClientTagEnabled()) {
      tags.push(['client', 'NoorNote2']);
    }

    for (const member of set.publicMembers) {
      tags.push(['p', member.pubkey, member.relay || '']);
    }

    // Encrypt private members
    let content = '';
    if (set.privateMembers.length > 0) {
      const privateTags = set.privateMembers.map(m => [
        'p',
        m.pubkey,
        m.relay || '',
      ]);
      content = await encryptContent(JSON.stringify(privateTags), user.pubkey);
    }

    const event = {
      kind: 30000,
      created_at: now(),
      tags,
      content,
      pubkey: user.pubkey,
    };

    const signed = await signEvent(event);
    if (!signed) {
      logger.error('Tribes', `Failed to sign event for tribe: ${set.d}`);
      continue;
    }

    await publishEvent(signed);
    totalPublished++;

    logger.info(
      'Tribes',
      `Published tribe "${set.d || 'root'}": ${set.publicMembers.length} public + ${set.privateMembers.length} private`
    );
  }

  // Publish folder order metadata (NIP-78) — exclude tombstoned tribes so
  // they don't reappear via the order event after suppression elsewhere.
  const folderOrder = setData.metadata.setOrder
    .filter(d => d !== '')
    .filter(d => !isTribeTombstoned(d));
  if (folderOrder.length > 0) {
    const orderTags: string[][] = [['d', 'noornote:tribe-folders-order']];

    for (const tribeName of folderOrder) {
      const coordinate = `30000:${user.pubkey}:tribes/${tribeName}`;
      orderTags.push(['a', coordinate]);
    }

    const orderEvent = {
      kind: 30078,
      created_at: now(),
      tags: orderTags,
      content: '',
      pubkey: user.pubkey,
    };

    const signedOrderEvent = await signEvent(orderEvent);
    if (signedOrderEvent) {
      await publishEvent(signedOrderEvent);
      logger.info(
        'Tribes',
        `Published folder order metadata with ${folderOrder.length} tribes`
      );
    }
  }

  logger.info('Tribes', `Published ${totalPublished} tribe events to relays`);
}

// ============================================================
// HELPER FUNCTIONS
// ============================================================

function tagsToMembers(tags: string[][], timestamp: number): TribeMember[] {
  const items: TribeMember[] = [];

  for (const tag of tags) {
    if (tag[0] === 'p' && tag[1]) {
      items.push({
        id: tag[1],
        pubkey: tag[1],
        relay: tag[2] || '',
        addedAt: timestamp,
      });
    }
  }

  return items;
}

async function decryptPrivateMembers(
  ciphertext: string,
  pubkey: string
): Promise<TribeMember[]> {
  const plaintext = await decryptContent(ciphertext, pubkey);
  if (!plaintext) return [];

  try {
    // NIP-04-encrypted member list payload: array of p-tags (user-published)
    const tags = JSON.parse(plaintext) as unknown;
    // Narrow to string[][] — malformed entries are skipped by tagsToMembers
    if (
      !Array.isArray(tags) ||
      !tags.every(t => Array.isArray(t) && t.every(v => typeof v === 'string'))
    ) {
      return [];
    }
    return tagsToMembers(tags as string[][], now());
  } catch {
    return [];
  }
}

// ============================================================
// TRIBE MANAGER (UI Component for Sidebar)
// ============================================================

export class TribeManager {
  private containerElement: HTMLElement;
  private authService: AuthService;
  private modalService: ModalService;
  private profileService: UserProfileService;
  private adapter: TribeStorageAdapter;

  // View state
  private currentFolderId: string = ''; // '' = root
  private membersCache: Map<string, MemberWithProfile> = new Map();
  private isLoading: boolean = false;

  // Event handler for cleanup
  private closeDropdownHandler: ((e: Event) => void) | null = null;

  constructor(containerElement: HTMLElement) {
    this.containerElement = containerElement;
    this.authService = AuthService.getInstance();
    this.modalService = ModalService.getInstance();
    this.profileService = UserProfileService.getInstance();
    this.adapter = new TribeStorageAdapter();

    this.setupEventListeners();
  }

  // ===== Sync Helper Methods (inlined) =====

  private calculateDiff(
    browserItems: TribeMember[],
    sourceItems: TribeMember[]
  ): SyncDiff {
    diagLog('lists', 'TribeListManager.calculateDiff', {
      browserCount: browserItems.length,
      sourceCount: sourceItems.length,
    });
    const browserMap = new Map(browserItems.map(item => [item.pubkey, item]));
    const sourceMap = new Map(sourceItems.map(item => [item.pubkey, item]));

    const added = sourceItems.filter(item => !browserMap.has(item.pubkey));
    const removed = browserItems.filter(item => !sourceMap.has(item.pubkey));

    // Items in both - check for category changes
    const unchanged: TribeMember[] = [];
    const moved: MovedMember[] = [];

    for (const browserItem of browserItems) {
      const sourceItem = sourceMap.get(browserItem.pubkey);
      if (sourceItem) {
        const browserCategory = browserItem.category || '';
        const sourceCategory = sourceItem.category || '';
        if (browserCategory !== sourceCategory) {
          moved.push({ browserItem, sourceItem });
        } else {
          unchanged.push(browserItem);
        }
      }
    }

    return { added, removed, unchanged, moved };
  }

  private mergeItems(
    browserItems: TribeMember[],
    newItems: TribeMember[]
  ): TribeMember[] {
    return mergeByKey(browserItems, newItems, 'pubkey');
  }

  private async syncFromRelays(): Promise<SyncFromRelaysResult> {
    // Snapshot browser state BEFORE fetch (fetch takes 2-10s, user could change list meanwhile)
    const browserItems = this.adapter.getBrowserItems();
    diagLog('lists', 'TribeListManager.syncFromRelays: browserItems', {
      count: browserItems.length,
      items: browserItems.map(m => ({
        pubkey: m.pubkey.slice(0, 8),
        category: m.category,
      })),
    });
    const fetchResult = (await this.adapter.fetchFromRelays()) as {
      items: TribeMember[];
      relayContentWasEmpty: boolean;
      categoryAssignments?: Map<string, string>;
      categories?: string[];
      relayTimestamp: number;
    };
    diagLog('lists', 'TribeListManager.syncFromRelays: fetchResult', {
      itemCount: fetchResult.items.length,
      relayContentWasEmpty: fetchResult.relayContentWasEmpty,
      categories: fetchResult.categories,
    });
    const diff = this.calculateDiff(browserItems, fetchResult.items);

    // Use full state comparison (checks ALL differences, not just added/removed/moved)
    const requiresConfirmation = hasAnyDifference(
      fetchResult.items,
      fetchResult.categories
    );
    diagLog('lists', 'TribeListManager.syncFromRelays: diff', {
      added: diff.added.length,
      removed: diff.removed.length,
      unchanged: diff.unchanged.length,
      moved: diff.moved.length,
      requiresConfirmation,
    });

    const result: SyncFromRelaysResult = {
      requiresConfirmation,
      diff,
      relayItems: fetchResult.items,
      relayContentWasEmpty: fetchResult.relayContentWasEmpty,
      relayTimestamp: fetchResult.relayTimestamp,
    };
    if (fetchResult.categoryAssignments)
      result.categoryAssignments = fetchResult.categoryAssignments;
    if (fetchResult.categories) result.categories = fetchResult.categories;
    return result;
  }

  private applySync(
    strategy: 'merge' | 'overwrite',
    items: TribeMember[]
  ): void {
    if (strategy === 'overwrite') {
      this.adapter.setBrowserItems(items);
    } else {
      const merged = this.mergeItems(this.adapter.getBrowserItems(), items);
      this.adapter.setBrowserItems(merged);
    }
  }

  /**
   * Merge new members from file: adds members AND their folder assignments
   */
  private async mergeFromFile(newMembers: TribeMember[]): Promise<void> {
    if (newMembers.length === 0) return;

    // Add members to browser storage
    const currentMembers = this.adapter.getBrowserItems();
    const existingPubkeys = new Set(currentMembers.map(m => m.pubkey));
    const membersToAdd = newMembers.filter(m => !existingPubkeys.has(m.pubkey));

    if (membersToAdd.length === 0) return;

    this.adapter.setBrowserItems([...currentMembers, ...membersToAdd]);

    // Add folder assignments for new members
    for (const member of membersToAdd) {
      if (member.category) {
        const folderId = `folder_${member.category}`;
        // Create folder if doesn't exist
        if (!getFolder(folderId)) {
          createFolder(member.category);
        }
        moveMemberToFolder(member.id, folderId);
      }
    }
  }

  private async syncFromFile(): Promise<SyncFromFileResult> {
    // Read full file data for proper comparison
    const fileData = await readFromFile();
    const { members: fileItems } = extractFromSetData(fileData);
    const browserItems = this.adapter.getBrowserItems();
    const diff = this.calculateDiff(browserItems, fileItems);

    // Use full state comparison (checks ALL differences)
    const requiresConfirmation = hasAnyDifferenceFromFile(fileData);

    return { requiresConfirmation, diff, fileItems };
  }

  private setupEventListeners(): void {
    eventBus.on('tribe:updated', () => {
      this.refreshIfActive();
    });

    eventBus.on('user:logout', () => {
      this.currentFolderId = '';
      this.membersCache.clear();
    });

    // On user switch, clear cache and refresh if active
    eventBus.on('user:login', () => {
      this.currentFolderId = '';
      this.membersCache.clear();
      this.refreshIfActive();
    });

    // Re-render when sync mode changes (Manual <-> Easy)
    eventBus.on('list-sync-mode:changed', () => {
      this.refreshIfActive();
    });
  }

  private refreshIfActive(): void {
    const listTab = this.containerElement.querySelector(
      '[data-tab-content="list-tribes"]'
    );
    if (listTab && listTab.classList.contains('tab-content--active')) {
      void this.renderTribesTab(listTab as HTMLElement);
    }
  }

  /**
   * Handle tab switch (called by MainLayout)
   */
  public handleTabSwitch(tabName: string, content: HTMLElement): void {
    if (tabName === 'tribes') {
      void this.renderTribesTab(content);
    }
  }

  /**
   * Public render method (called by MainLayout)
   */
  public async renderListTab(container: HTMLElement): Promise<void> {
    await this.renderTribesTab(container);
  }

  /**
   * Main render function
   */
  private async renderTribesTab(container: HTMLElement): Promise<void> {
    const currentUser = this.authService.getCurrentUser();

    if (!currentUser) {
      container.innerHTML = `
        <div class="tribes-empty-state">
          <p>${_('Log in to see your tribes')}</p>
        </div>
      `;
      return;
    }

    // Show loading
    container.innerHTML = `
      <div class="tribes-loading">${_('Loading tribes...')}</div>
    `;

    try {
      // Fetch all members from browser storage
      await this.loadMembers();

      // Render the view
      await this.renderCurrentView(container);
    } catch (error) {
      console.error('Failed to render tribes:', error);
      container.innerHTML = `
        <div class="tribes-empty-state">
          <p>${_('Failed to load tribes')}</p>
        </div>
      `;
    }
  }

  /**
   * Load all tribe members and their profiles
   */
  private async loadMembers(): Promise<void> {
    if (this.isLoading) return;
    this.isLoading = true;

    try {
      // Check browser storage first
      let membersFromBrowser = getMembers();

      // If empty, try to restore from file
      if (membersFromBrowser.length === 0) {
        try {
          const fileMembers = await getFileMembers();
          if (fileMembers.length > 0) {
            await restoreFromFile();
            membersFromBrowser = getMembers();
          }
        } catch {
          // File restore failed, try relays
        }
      }

      // If still empty, try relays
      if (membersFromBrowser.length === 0) {
        try {
          const relayResult = await fetchFromRelays();
          if (relayResult.items.length > 0) {
            // Apply relay result with folders and assignments
            applyRelayFetchResult(
              relayResult.items,
              relayResult.categoryAssignments,
              relayResult.categories
            );
            membersFromBrowser = getMembers();
          }
        } catch {
          // Relay fetch failed, continue with empty
        }
      }

      if (membersFromBrowser.length === 0) {
        this.membersCache.clear();
        return;
      }

      // Sort members by addedAt DESC (newest first) for initial display
      const sortedMembers = [...membersFromBrowser].sort(
        (a, b) => (b.addedAt || 0) - (a.addedAt || 0)
      );

      // Fetch profiles for all members
      const profiles = await Promise.all(
        sortedMembers.map(m => this.profileService.getUserProfile(m.pubkey))
      );

      this.membersCache.clear();

      // Check if this is first initialization (no root order yet)
      const isFirstInit = !hasRootOrder();

      // Process in sorted order (newest first)
      for (let i = 0; i < sortedMembers.length; i++) {
        const member = sortedMembers[i];
        if (!member) continue;
        const profile = profiles[i];
        const memberWithProfile: MemberWithProfile = {
          id: member.id,
          pubkey: member.pubkey,
          isPrivate: member.isPrivate || false,
        };
        if (member.relay) memberWithProfile.relay = member.relay;
        if (member.addedAt) memberWithProfile.addedAt = member.addedAt;
        if (member.category) memberWithProfile.category = member.category;
        if (profile) memberWithProfile.profile = profile;
        this.membersCache.set(member.pubkey, memberWithProfile);
      }

      // On first init, build root order from sorted members (newest first)
      if (isFirstInit) {
        const rootOrderItems = sortedMembers.map(m => ({
          type: 'member' as const,
          id: m.id,
        }));
        setRootOrder(rootOrderItems);
      }
    } finally {
      this.isLoading = false;
    }
  }

  /**
   * Render current view (root or folder)
   */
  private async renderCurrentView(container: HTMLElement): Promise<void> {
    const isInFolder = this.currentFolderId !== '';
    const folder = isInFolder ? getFolder(this.currentFolderId) : undefined;

    // Build HTML structure
    container.innerHTML = `
      ${this.renderHeader(folder)}
      ${isInFolder ? this.renderBreadcrumb(folder) : ''}
      <div class="grid-3-col"></div>
    `;

    // Bind header buttons
    this.bindHeaderButtons(container);

    // Render grid content
    const grid = container.querySelector('.grid-3-col') as HTMLElement;
    await this.renderGridContent(grid);
  }

  private renderHeader(folder: TribeFolder | undefined): string {
    const title = folder ? folder.name : _('Tribes');
    return renderListHeader(title, [
      {
        action: 'new-tribe',
        icon: '<svg width="16" height="16"><use href="#icon-folder"/></svg>',
        label: _('Tribe'),
      },
      {
        action: 'new-member',
        icon: '<svg width="16" height="16"><use href="#icon-tribe"/></svg>',
        label: _('Member'),
      },
    ]);
  }

  private renderBreadcrumb(folder: TribeFolder | undefined): string {
    if (!folder) return '';
    return renderListBreadcrumb(_('Tribes'), folder.name);
  }

  /**
   * Render grid content (cards)
   */
  private async renderGridContent(grid: HTMLElement): Promise<void> {
    grid.innerHTML = '';

    if (this.currentFolderId !== '') {
      // In a folder - show up navigator first
      const upNav = new UpNavigator({
        onClick: () => this.navigateToRoot(),
        onDrop: async memberPubkey => {
          await this.moveMemberToFolderUI(memberPubkey, '');
        },
      });
      grid.appendChild(upNav.render());

      // Get members in this folder
      const memberIds = getMembersInFolder(this.currentFolderId);
      for (const memberId of memberIds) {
        const pubkey = extractPubkeyFromMemberId(memberId);
        const member = this.membersCache.get(pubkey);
        if (member) {
          const card = await this.createMemberCard(member);
          grid.appendChild(card);
        }
      }
    } else {
      // Root view - mixed folders and members
      const rootOrderItems = getRootOrder();
      const renderedIds = new Set<string>();

      // Tribes: Only render folders at root (members must always be in a tribe)
      for (const item of rootOrderItems) {
        if (item.type === 'folder') {
          const folder = getFolder(item.id);
          if (folder) {
            const card = this.createFolderCard(folder);
            grid.appendChild(card);
            renderedIds.add(item.id);
          }
        }
        // Skip 'member' type - tribes don't allow root members
      }

      // Add any new items not in root order yet
      const folders = getFolders();
      for (const folder of folders) {
        if (!renderedIds.has(folder.id)) {
          const card = this.createFolderCard(folder);
          grid.appendChild(card);
          addToRootOrder('folder', folder.id);
        }
      }

      // Tribes: Members are NEVER shown at root - they must always be in a tribe
    }

    // Check empty state
    if (grid.children.length === 0) {
      grid.innerHTML = `
        <div class="tribes-empty-state" style="grid-column: 1 / -1;">
          <p>${_('No tribe members yet')}</p>
        </div>
      `;
    }

    // Setup drag & drop for reordering
    this.initGridDragDrop(grid);
  }

  /**
   * Create a member card
   */
  private async createMemberCard(
    member: MemberWithProfile
  ): Promise<HTMLElement> {
    // Build move targets: all folders except current one
    const allFolders = getFolders();
    const currentFolder = this.currentFolderId;
    const moveTargets = allFolders
      .filter(f => f.id !== currentFolder)
      .map(f => ({ id: f.id, label: f.name }));

    const card = new TribeMemberCard(
      {
        pubkey: member.pubkey,
        isPrivate: member.isPrivate,
        folderId: getMemberFolder(member.id),
      },
      {
        onDelete: async (pubkey: string) => {
          await this.deleteMember(pubkey);
        },
        moveTargets,
        onMove: async (pubkey: string, targetFolderId: string) => {
          await this.moveMemberToFolderUI(pubkey, targetFolderId);
        },
      }
    );

    return card.render();
  }

  /**
   * Get actual item count for a folder by counting real items in browser storage
   */
  private getActualFolderItemCount(folderId: string): number {
    const realMemberPubkeys = new Set(getMembers().map(m => m.pubkey));
    const assignedPubkeys = getMemberPubkeysInFolder(folderId);
    return assignedPubkeys.filter(pk => realMemberPubkeys.has(pk)).length;
  }

  /**
   * Create a folder card
   */
  private createFolderCard(folder: TribeFolder): HTMLElement {
    const folderData: FolderData = {
      id: folder.id,
      name: folder.name,
      itemCount: this.getActualFolderItemCount(folder.id),
      isMounted: false, // Tribes don't support profile mounting
    };

    const card = new FolderCard(folderData, {
      onClick: folderId => this.navigateToFolder(folderId),
      onEdit: folderId => this.editFolder(folderId),
      onDelete: async folderId => {
        await this.deleteFolderUI(folderId);
      },
      onDrop: async (memberPubkey, folderId) => {
        await this.moveMemberToFolderUI(memberPubkey, folderId);
      },
      onDragStart: _folderId => {
        // Drag state tracked internally by setupGridDragDrop
      },
      onDragEnd: () => {
        // Drag state tracked internally by setupGridDragDrop
      },
      showMountCheckbox: false, // Tribes don't support profile mounting
    });

    return card.render();
  }

  /**
   * Setup mouse-based drag & drop for grid reordering
   */
  private initGridDragDrop(grid: HTMLElement): void {
    setupGridDragDrop(grid, {
      itemSelector: '[data-tribe-member], [data-folder]',
      excludeSelector: 'button.delete, .move',
      placeholderClass: 'tribe-member-card-placeholder',
      getItemId: el => el.dataset.pubkey || el.dataset.folderId || null,
      onDrop: (draggedId, draggedEl, dropTarget) => {
        const targetId =
          dropTarget.dataset.pubkey || dropTarget.dataset.folderId;
        const isDraggingMember = draggedEl.dataset.tribeMember !== undefined;
        const isDraggingFolder = draggedEl.dataset.folder !== undefined;
        const isTargetFolder = dropTarget.dataset.folder !== undefined;
        const isTargetUpNav = dropTarget.dataset.upNav !== undefined;

        if (isTargetUpNav && isDraggingMember) {
          void this.moveMemberToFolderUI(draggedId, '');
        } else if (isTargetFolder && isDraggingMember && targetId) {
          void this.moveMemberToFolderUI(draggedId, targetId);
        } else if (targetId && targetId !== draggedId) {
          if (this.currentFolderId && isDraggingMember) {
            const membersInFolderList = getMembersInFolder(
              this.currentFolderId
            );
            const targetIndex = membersInFolderList.findIndex(
              id => id === targetId
            );
            if (targetIndex !== -1) {
              moveItemToPosition(draggedId, targetIndex);
              grid.insertBefore(draggedEl, dropTarget);
              eventBus.emit('tribe:updated');
            }
          } else {
            const draggedType = isDraggingFolder ? 'folder' : 'member';
            const rootOrderItems = getRootOrder();
            const targetIndex = rootOrderItems.findIndex(
              item => item.id === targetId
            );
            if (targetIndex !== -1) {
              moveInRootOrder(
                draggedType as 'folder' | 'member',
                draggedId,
                targetIndex
              );
              grid.insertBefore(draggedEl, dropTarget);
              eventBus.emit('tribe:updated');
            }
          }
        }
      },
    });
  }

  private navigateToFolder(folderId: string): void {
    this.currentFolderId = folderId;
    this.rerenderCurrentView();
  }

  private navigateToRoot(): void {
    this.currentFolderId = '';
    this.rerenderCurrentView();
  }

  private rerenderCurrentView(): void {
    const container = this.containerElement.querySelector(
      '[data-tab-content="list-tribes"]'
    );
    if (container) {
      void this.renderCurrentView(container as HTMLElement);
    }
  }

  /**
   * Delete member from tribe
   */
  private async deleteMember(pubkey: string): Promise<void> {
    try {
      removeMember(pubkey);
      this.membersCache.delete(pubkey);

      ToastService.show(_('Member removed'), 'success');
      this.rerenderCurrentView();

      // Reliable propagation: republish parent tribe set IMMEDIATELY, bypassing debounce.
      diagLog('lists', 'immediate publish after deleteMember — start', {
        pubkey: pubkey.slice(0, 8),
      });
      try {
        await publishToRelays();
        diagLog('lists', 'immediate publish after deleteMember — done', {
          pubkey: pubkey.slice(0, 8),
        });
      } catch (pubErr) {
        diagLog('lists', 'immediate publish after deleteMember — FAILED', {
          pubkey: pubkey.slice(0, 8),
          error: String(pubErr),
        });
        logger.warn(
          'Tribes',
          `Immediate publish after member delete failed: ${String(pubErr)}`
        );
      }
    } catch (error) {
      console.error('Failed to delete member:', error);
      ToastService.show(_('Failed to remove member'), 'error');
    }
  }

  /**
   * Edit folder (rename)
   */
  private editFolder(folderId: string): void {
    const folder = getFolder(folderId);
    if (!folder) return;

    const oldName = folder.name;

    const modal = new EditFolderModal({
      currentName: folder.name,
      onSave: async (newName: string) => {
        // Eager NIP-09 kind:5 deletion for the OLD tribe coordinate
        if (oldName && oldName !== newName) {
          const currentUser = this.authService.getCurrentUser();
          if (currentUser) {
            const oldCoordinate = `30000:${currentUser.pubkey}:tribes/${oldName}`;
            diagLog('lists', 'eager kind:5 publish for tribe rename — start', {
              oldName,
              newName,
              oldCoordinate,
            });
            try {
              const ok =
                await DeletionService.getInstance().deleteByCoordinates(
                  [oldCoordinate],
                  `Tribe renamed from "${oldName}" to "${newName}"`
                );
              diagLog('lists', 'eager kind:5 publish for tribe rename — done', {
                oldName,
                newName,
                ok,
              });
            } catch (kind5Err) {
              diagLog(
                'lists',
                'eager kind:5 publish for tribe rename — FAILED',
                { oldName, newName, error: String(kind5Err) }
              );
              logger.warn(
                'Tribes',
                `Eager kind:5 publish failed for tribe rename "${oldName}" → "${newName}": ${String(kind5Err)}`
              );
            }
          }
        }

        // Tombstone the old tribe name; clear any tombstone on the new name
        // in case the user is reviving a previously deleted tribe.
        if (oldName && oldName !== newName) {
          addTribeTombstone(oldName);
        }
        removeTribeTombstone(newName);

        renameFolder(folderId, newName);
        ToastService.show(_('Tribe renamed'), 'success');
        this.rerenderCurrentView();
      },
    });

    modal.show();
  }

  /**
   * Delete folder (UI handler with confirmation)
   */
  private async deleteFolderUI(folderId: string): Promise<void> {
    const folder = getFolder(folderId);
    if (!folder) return;

    const itemCount = this.getActualFolderItemCount(folderId);
    const message =
      itemCount > 0
        ? itemCount === 1
          ? _('Delete tribe "%s"? 1 member will be deleted.', folder.name)
          : _(
              'Delete tribe "%s"? %s members will be deleted.',
              folder.name,
              itemCount
            )
        : _('Delete tribe "%s"?', folder.name);

    this.modalService.show({
      title: _('Delete Tribe'),
      content: `
        <div style="padding: 1rem 0;">
          <p>${message}</p>
        </div>
        <div style="display: grid; grid-auto-flow: column; gap: 0.5rem; justify-content: end; margin-top: 1.5rem;">
          <button class="btn-v2 btn-v2--filled" data-action="cancel">${_('Cancel')}</button>
          <button class="btn-v2 btn-v2--filled btn-v2--danger" data-action="confirm">${_('Delete')}</button>
        </div>
      `,
      width: '400px',
      closeOnOverlay: true,
      closeOnEsc: true,
    });

    setTimeout(() => {
      const cancelBtn = document.querySelector('[data-action="cancel"]');
      const confirmBtn = document.querySelector('[data-action="confirm"]');

      cancelBtn?.addEventListener('click', () => {
        this.modalService.hide();
      });

      confirmBtn?.addEventListener('click', async () => {
        try {
          // Eager NIP-09 kind:5 deletion BEFORE local mutation
          const tribeName = folder.name;
          if (tribeName) {
            const currentUser = this.authService.getCurrentUser();
            if (currentUser) {
              const coordinate = `30000:${currentUser.pubkey}:tribes/${tribeName}`;
              diagLog(
                'lists',
                'eager kind:5 publish for tribe delete — start',
                { tribeName, coordinate }
              );
              try {
                const ok =
                  await DeletionService.getInstance().deleteByCoordinates(
                    [coordinate],
                    `Tribe "${tribeName}" deleted`
                  );
                diagLog(
                  'lists',
                  'eager kind:5 publish for tribe delete — done',
                  { tribeName, ok }
                );
              } catch (kind5Err) {
                diagLog(
                  'lists',
                  'eager kind:5 publish for tribe delete — FAILED',
                  { tribeName, error: String(kind5Err) }
                );
                logger.warn(
                  'Tribes',
                  `Eager kind:5 publish failed for tribe "${tribeName}": ${String(kind5Err)}`
                );
              }
            }
          }

          // Record a client-side tombstone so this tribe cannot resurrect on
          // this device, regardless of what relays still serve.
          addTribeTombstone(tribeName);

          // Get member pubkeys and delete them
          const pubkeys = getMemberPubkeysInFolder(folderId);
          for (const pubkey of pubkeys) {
            removeMember(pubkey);
            this.membersCache.delete(pubkey);
          }

          // Delete folder
          deleteFolder(folderId);

          ToastService.show(_('Tribe deleted'), 'success');

          if (this.currentFolderId === folderId) {
            this.currentFolderId = '';
          }

          this.modalService.hide();
          this.rerenderCurrentView();

          // Reliable propagation: republish remaining tribes IMMEDIATELY (kind:30000 for other tribes + kind:30078 order)
          diagLog(
            'lists',
            'immediate publish after deleteFolderUI(tribe) — start'
          );
          try {
            await publishToRelays();
            diagLog(
              'lists',
              'immediate publish after deleteFolderUI(tribe) — done'
            );
          } catch (pubErr) {
            diagLog(
              'lists',
              'immediate publish after deleteFolderUI(tribe) — FAILED',
              { error: String(pubErr) }
            );
            logger.warn(
              'Tribes',
              `Immediate publish after tribe delete failed: ${String(pubErr)}`
            );
          }
        } catch (error) {
          console.error('Failed to delete tribe:', error);
          ToastService.show(_('Failed to delete tribe'), 'error');
          this.modalService.hide();
        }
      });
    }, 0);
  }

  /**
   * Move member to a different folder (UI handler)
   */
  private async moveMemberToFolderUI(
    memberPubkey: string,
    targetFolderId: string
  ): Promise<void> {
    try {
      // Tribes: Members must always be in a folder, never at root
      if (targetFolderId === '') {
        ToastService.show(_('Members must be in a tribe'), 'error');
        return;
      }

      const targetFolder = getFolder(targetFolderId);
      if (!targetFolder) {
        ToastService.show(_('Target tribe not found'), 'error');
        return;
      }

      const targetCategoryName = targetFolder.name;

      // Update folder assignment
      moveMemberToFolder(memberPubkey, targetFolderId);

      // Update category in browser storage
      const currentItems = getMembers();
      const updatedItems = currentItems.map(item => {
        if (item.pubkey === memberPubkey || item.id === memberPubkey) {
          return { ...item, category: targetCategoryName };
        }
        return item;
      });
      setMembers(updatedItems);

      ToastService.show(_('Moved to %s', targetFolder.name), 'success');
      this.rerenderCurrentView();
    } catch (error) {
      console.error('Failed to move member:', error);
      ToastService.show(_('Failed to move member'), 'error');
    }
  }

  /**
   * Create new tribe (folder)
   */
  private createNewTribe(): void {
    const modal = new NewFolderModal({
      onConfirm: (name: string) => {
        createFolder(name);
        ToastService.show(_('Tribe created'), 'success');
        this.rerenderCurrentView();
      },
    });

    modal.show();
  }

  /**
   * Add new member(s) to tribe
   */
  private addNewMember(): void {
    const allTribes = getFolders();

    const container = document.createElement('div');
    container.className = 'new-bookmark-modal';

    container.innerHTML = `
      <div class="new-bookmark-modal__content">
        <div class="form-group">
          <label for="tribe-member-input">${_('Members (@username, comma-separated)')}</label>
          <textarea
            id="tribe-member-input"
            class="input"
            placeholder="${_('@alice, @bob, @charlie...')}"
            rows="3"
            autocomplete="off"
          ></textarea>
          <p style="margin-top: 0.5rem; font-size: 0.875rem; color: var(--color-text-secondary);">${_('Type @ to search your follows')}</p>
        </div>

        <div class="form-group">
          <label>${_('Tribe')}</label>
          <div data-tribe-select-mount></div>
        </div>

        <div class="new-bookmark-modal__actions">
          <button type="button" class="btn-v2 btn-v2--outline" id="tribe-member-cancel-btn">
            ${_('Cancel')}
          </button>
          <button type="button" class="btn-v2 btn-v2--filled" id="tribe-member-save-btn" ${allTribes.length === 0 ? 'disabled' : ''}>
            ${_('Add Members')}
          </button>
        </div>
      </div>
    `;

    let tribeDropdown: NnDropdown | null = null;

    this.modalService.show({
      title: _('Add Members to Tribe'),
      content: container,
      width: '450px',
      closeOnOverlay: true,
      closeOnEsc: true,
      onClose: () => {
        tribeDropdown?.destroy();
        tribeDropdown = null;
      },
    });

    setTimeout(async () => {
      const input = document.getElementById(
        'tribe-member-input'
      ) as HTMLTextAreaElement;
      const cancelBtn = document.getElementById('tribe-member-cancel-btn');
      const saveBtn = document.getElementById('tribe-member-save-btn');

      input?.focus();

      const tribeMount = container.querySelector<HTMLElement>(
        '[data-tribe-select-mount]'
      );
      if (tribeMount) {
        tribeDropdown = new NnDropdown({
          options:
            allTribes.length === 0
              ? [{ value: '', label: _('No tribes available') }]
              : allTribes.map(t => ({
                  value: t.id,
                  label: escapeHtml(t.name),
                })),
          selectedValue: '',
          onChange: () => {},
        });
        tribeMount.appendChild(tribeDropdown.getElement());
      }

      const { MentionAutocomplete } = await import(
        '../components/mentions/MentionAutocomplete'
      );
      const mentionAutocomplete = new MentionAutocomplete({
        textareaSelector: '#tribe-member-input',
      });
      mentionAutocomplete.init();

      const handleSave = async () => {
        const selectedTribeId = tribeDropdown?.getValue() || '';
        const inputValue = input?.value.trim();

        if (!selectedTribeId || !inputValue) {
          ToastService.show(
            _('Please enter members and select a tribe'),
            'error'
          );
          return;
        }

        await this.processAddMembers(inputValue, selectedTribeId);
        this.modalService.hide();
      };

      cancelBtn?.addEventListener('click', () => {
        this.modalService.hide();
      });

      saveBtn?.addEventListener('click', handleSave);

      input?.addEventListener('keydown', e => {
        if (e.key === 'Enter' && e.ctrlKey) {
          void handleSave();
        } else if (e.key === 'Escape') {
          this.modalService.hide();
        }
      });
    }, 0);
  }

  /**
   * Process adding members from comma-separated @mentions or npubs
   */
  private async processAddMembers(
    inputValue: string,
    tribeId: string
  ): Promise<void> {
    try {
      const { extractPubkeysFromText } = await import('../helpers/nip19');
      const pubkeys = extractPubkeysFromText(inputValue);

      if (pubkeys.length === 0) {
        ToastService.show(_('No valid npubs or mentions found.'), 'error');
        return;
      }

      const folder = getFolder(tribeId);
      const categoryName = folder?.name || '';

      let added = 0;
      const addedPubkeys: string[] = [];

      for (const pubkey of pubkeys) {
        try {
          addMember(pubkey, false, categoryName, tribeId);
          addedPubkeys.push(pubkey);
          added++;
        } catch (error) {
          console.error(`Failed to add member ${pubkey}:`, error);
        }
      }

      if (added > 0) {
        for (const pubkey of addedPubkeys) {
          const profile = await this.profileService.getUserProfile(pubkey);
          const browserItem = getMember(pubkey);
          if (browserItem) {
            this.membersCache.set(pubkey, {
              ...browserItem,
              profile: profile || undefined,
              isPrivate: browserItem.isPrivate || false,
            });
          }
        }

        ToastService.show(
          tn('Added %s member', 'Added %s members', added),
          'success'
        );

        if (this.currentFolderId === tribeId || this.currentFolderId === '') {
          this.rerenderCurrentView();
        }
      } else {
        ToastService.show(_('No members added'), 'error');
      }
    } catch (error) {
      console.error('Failed to add members:', error);
      ToastService.show(_('Failed to add members'), 'error');
    }
  }

  /**
   * Bind header buttons (New dropdown)
   */
  private bindHeaderButtons(container: HTMLElement): void {
    const closeRef = { current: this.closeDropdownHandler };
    bindHeaderDropdown(container, closeRef);
    this.closeDropdownHandler = closeRef.current;

    const dropdown = container.querySelector('[data-list-header-dropdown]');
    const newTribeBtn = container.querySelector('[data-action="new-tribe"]');
    const newMemberBtn = container.querySelector('[data-action="new-member"]');

    const rootNav = container.querySelector('[data-navigate="root"]');
    rootNav?.addEventListener('click', () => this.navigateToRoot());

    newTribeBtn?.addEventListener('click', () => {
      dropdown?.classList.remove('nn-dropdown--open');
      this.createNewTribe();
    });

    newMemberBtn?.addEventListener('click', () => {
      dropdown?.classList.remove('nn-dropdown--open');
      this.addNewMember();
    });
  }

  /**
   * Run a sync action on behalf of the ED-b list-sync panel (see
   * ListSyncMode.runListSyncAction) — the same handlers the former
   * in-view sync section bound.
   */
  public handleSyncUiAction(action: ListSyncUiAction): void {
    switch (action) {
      case 'sync-from-relays':
        void this.handleSyncFromRelays(this.containerElement);
        break;
      case 'sync-to-relays':
        void this.handleSyncToRelays();
        break;
      case 'save-to-file':
        void this.handleSaveToFile();
        break;
      case 'restore-from-file':
        void this.handleRestoreFromFile(this.containerElement);
        break;
    }
  }

  /**
   * Sync from relays (Manual mode)
   */
  private async handleSyncFromRelays(container: HTMLElement): Promise<void> {
    const currentUser = this.authService.getCurrentUser();
    if (!currentUser) {
      ToastService.show(_('Please log in first'), 'error');
      return;
    }

    try {
      ToastService.show(_('Fetching from relays...'), 'info');
      const result = await this.syncFromRelays();

      if (result.requiresConfirmation) {
        // Convert moved items to MovedItemInfo format
        const movedItems: MovedItemInfo<TribeMember>[] = result.diff.moved.map(
          m => ({
            item: m.browserItem,
            browserFolder: m.browserItem.category || '',
            sourceFolder: m.sourceItem.category || '',
          })
        );

        const modal = new SyncConfirmationModal({
          listType: 'Tribes',
          added: result.diff.added,
          removed: result.diff.removed,
          moved: movedItems,
          getDisplayName: async (member: TribeMember) => {
            const cached = this.membersCache.get(member.pubkey);
            if (cached?.profile)
              return (
                cached.profile.display_name ||
                cached.profile.name ||
                `${member.pubkey.slice(0, 8)}...`
              );
            return `${member.pubkey.slice(0, 8)}...`;
          },
          onKeep: async () => {
            // Merge: combine both local + relay, then push back to relays
            const browserItems = this.adapter.getBrowserItems();
            const existingPubkeys = new Set(browserItems.map(m => m.pubkey));
            const newFromRelay = result.relayItems.filter(
              m => !existingPubkeys.has(m.pubkey)
            );

            if (newFromRelay.length > 0) {
              this.adapter.setBrowserItems([...browserItems, ...newFromRelay]);
              for (const member of newFromRelay) {
                if (member.category) {
                  const folderId = `folder_${member.category}`;
                  if (!getFolder(folderId)) {
                    createFolder(member.category);
                  }
                  moveMemberToFolder(member.id, folderId);
                }
              }
            }

            await this.adapter.publishToRelays(this.adapter.getBrowserItems());
            ToastService.show(_('Merged and synced to relays'), 'success');
            this.membersCache.clear();
            await this.loadMembers();
            await this.renderCurrentView(container);
          },
          onRelay: async () => {
            this.applySync('overwrite', result.relayItems);
            applyRelayFetchResult(
              result.relayItems,
              result.categoryAssignments,
              result.categories
            );
            ToastService.show(
              _(
                'Synced from relays (added %s, removed %s)',
                result.diff.added.length,
                result.diff.removed.length
              ),
              'success'
            );
            this.membersCache.clear();
            await this.loadMembers();
            await this.renderCurrentView(container);
          },
          onLocal: async () => {
            await this.adapter.publishToRelays(this.adapter.getBrowserItems());
            ToastService.show(_('Local tribes pushed to relays'), 'success');
            this.membersCache.clear();
            await this.loadMembers();
            await this.renderCurrentView(container);
          },
        });
        void modal.show();
      } else if (result.diff.added.length > 0) {
        this.applySync('merge', result.relayItems);
        applyRelayFetchResult(
          result.relayItems,
          result.categoryAssignments,
          result.categories
        );
        ToastService.show(
          `Synced ${result.diff.added.length} member${result.diff.added.length > 1 ? 's' : ''} from relays`,
          'success'
        );
        this.membersCache.clear();
        await this.loadMembers();
        await this.renderCurrentView(container);
      } else {
        // Even if no diff, ensure assignments are in sync with members
        applyRelayFetchResult(
          this.adapter.getBrowserItems(),
          result.categoryAssignments,
          result.categories
        );
        this.membersCache.clear();
        await this.loadMembers();
        await this.renderCurrentView(container);
        ToastService.show(_('Already up to date with relays'), 'info');
      }
    } catch (error) {
      console.error('Sync from relays failed:', error);
      ToastService.show(_('Failed to sync from relays'), 'error');
    }
  }

  /**
   * Sync to relays
   */
  private async handleSyncToRelays(): Promise<void> {
    try {
      ToastService.show(_('Publishing to relays...'), 'info');
      await publishToRelays();
      ToastService.show(_('Published to relays'), 'success');
    } catch (error) {
      console.error('Publish to relays failed:', error);
      ToastService.show(_('Failed to publish to relays'), 'error');
    }
  }

  /**
   * Save to file
   */
  private async handleSaveToFile(): Promise<void> {
    try {
      ToastService.show(_('Saving to file...'), 'info');
      if (PlatformService.getInstance().isDesktop) {
        await saveToFile();
      } else {
        downloadAsJson(this.adapter.getBrowserItems(), 'tribes');
      }
      ToastService.show(_('Saved to file'), 'success');
    } catch (error) {
      console.error('Save to file failed:', error);
      ToastService.show(_('Failed to save to file'), 'error');
    }
  }

  /**
   * Restore from file
   * In Browser/Mobile: shows file upload dialog
   * In Desktop: reads from local file
   */
  private async handleRestoreFromFile(container: HTMLElement): Promise<void> {
    try {
      let result: SyncFromFileResult;
      const isBrowser = PlatformService.getInstance().isBrowser;

      if (isBrowser) {
        // Browser/Mobile: Upload file via dialog
        const uploadedItems = await uploadJsonFile<TribeMember[]>();
        if (!uploadedItems) {
          return; // User cancelled
        }
        const browserItems = this.adapter.getBrowserItems();
        const diff = this.calculateDiff(browserItems, uploadedItems);
        result = {
          requiresConfirmation:
            diff.added.length > 0 ||
            diff.removed.length > 0 ||
            diff.moved.length > 0,
          diff,
          fileItems: uploadedItems,
        };
      } else {
        // Desktop: Read from local file
        ToastService.show(_('Reading from file...'), 'info');
        result = await this.syncFromFile();
      }

      // Full restore from uploaded/file items
      const fullRestoreFromItems = (items: TribeMember[]) => {
        this.adapter.setBrowserItems(items);
      };

      if (result.requiresConfirmation) {
        // Convert moved items to MovedItemInfo format
        const movedItems: MovedItemInfo<TribeMember>[] = result.diff.moved.map(
          m => ({
            item: m.browserItem,
            browserFolder: m.browserItem.category || '',
            sourceFolder: m.sourceItem.category || '',
          })
        );

        const modal = new SyncConfirmationModal({
          listType: 'Tribes (File)',
          added: result.diff.added,
          removed: result.diff.removed,
          moved: movedItems,
          getDisplayName: async (member: TribeMember) => {
            const cached = this.membersCache.get(member.pubkey);
            if (cached?.profile)
              return (
                cached.profile.display_name ||
                cached.profile.name ||
                `${member.pubkey.slice(0, 8)}...`
              );
            return `${member.pubkey.slice(0, 8)}...`;
          },
          onKeep: async () => {
            // Merge: add new members from file, then push to relays
            await this.mergeFromFile(result.diff.added);
            const mergedItems = this.adapter.getBrowserItems();
            await this.adapter.setFileItems(mergedItems);
            await this.adapter.publishToRelays(mergedItems);
            ToastService.show(
              _('Merged and synced to file + relays'),
              'success'
            );
            this.membersCache.clear();
            await this.loadMembers();
            await this.renderCurrentView(container);
          },
          onRelay: async () => {
            // Full restore: replace everything with file/uploaded data
            if (isBrowser) {
              fullRestoreFromItems(result.fileItems);
            } else {
              await restoreFromFile();
            }
            ToastService.show(
              `Restored from file (added ${result.diff.added.length}, removed ${result.diff.removed.length})`,
              'success'
            );
            this.membersCache.clear();
            await this.loadMembers();
            await this.renderCurrentView(container);
          },
          onLocal: async () => {
            await this.adapter.publishToRelays(this.adapter.getBrowserItems());
            ToastService.show(_('Local tribes pushed to relays'), 'success');
            this.membersCache.clear();
            await this.loadMembers();
            await this.renderCurrentView(container);
          },
        });
        void modal.show();
      } else if (result.diff.added.length > 0) {
        // No confirmation needed, but file has new items - do full restore
        if (isBrowser) {
          fullRestoreFromItems(result.fileItems);
        } else {
          await restoreFromFile();
        }
        ToastService.show(
          `Restored ${result.diff.added.length} member${result.diff.added.length > 1 ? 's' : ''} from file`,
          'success'
        );
        this.membersCache.clear();
        await this.loadMembers();
        await this.renderCurrentView(container);
      } else {
        ToastService.show(_('File is identical to current list'), 'info');
      }
    } catch (error) {
      console.error('Restore from file failed:', error);
      ToastService.show(
        `Failed to restore from file: ${String(error)}`,
        'error'
      );
    }
  }

  /**
   * Cleanup
   */
  public destroy(): void {
    if (this.closeDropdownHandler) {
      document.removeEventListener('click', this.closeDropdownHandler);
      this.closeDropdownHandler = null;
    }
  }
}

// ============================================================
// TRIBE VIEW (View Component for Timeline)
// ============================================================

export class TribeView extends View {
  private container: HTMLElement;
  private timeline: Timeline | null = null;
  private authService: AuthService;
  private currentTribeId: string = ''; // Current folder ID
  private currentTribes: TribeFolder[] = [];

  constructor() {
    super();
    this.authService = AuthService.getInstance();
    this.container = document.createElement('div');
    this.container.className = 'view-content view-content--tribe';
    void this.render();
  }

  /**
   * Render the view
   */
  private async render(): Promise<void> {
    // Get current user
    const currentUser = this.authService.getCurrentUser();
    if (!currentUser) {
      this.container.innerHTML = `<div class="tribe-view__error">${_('Please login to view tribes')}</div>`;
      return;
    }

    // Load tribes in root order
    this.currentTribes = getFoldersInRootOrder();

    if (this.currentTribes.length === 0 || !this.currentTribes[0]) {
      this.container.innerHTML = `<div class="tribe-view__error">${_('No tribes found. Create one in the sidebar.')}</div>`;
      return;
    }

    // Set first tribe as current
    this.currentTribeId = this.currentTribes[0].id;

    // Build header with tabs and edit link
    const header = document.createElement('div');
    header.className = 'tribe-view__header';

    // Tabs container
    const tabsContainer = document.createElement('div');
    tabsContainer.className = 'tribe-view__tabs-container';

    // Tabs
    const tabs = document.createElement('div');
    tabs.className = 'tabs';

    // Tribe tabs (in root order)
    for (let i = 0; i < this.currentTribes.length; i++) {
      const tribe = this.currentTribes[i];
      if (!tribe) continue;
      const isActive = i === 0; // First tribe is active
      const tab = this.createTab(tribe.id, tribe.name, isActive);
      tabs.appendChild(tab);
    }

    tabsContainer.appendChild(tabs);

    // Edit link
    const editLink = document.createElement('button');
    editLink.className = 'tribe-view__edit-link';
    editLink.textContent = _('Edit ›');
    editLink.addEventListener('click', () => {
      eventBus.emit('list:open', { listType: 'tribes' });
    });

    tabsContainer.appendChild(editLink);
    header.appendChild(tabsContainer);
    this.container.appendChild(header);

    // Timeline container
    const timelineContainer = document.createElement('div');
    timelineContainer.className = 'tribe-view__timeline';
    this.container.appendChild(timelineContainer);

    // Create initial timeline for first tribe
    await this.updateTimeline(currentUser.pubkey);
  }

  /**
   * Create a tab button
   */
  private createTab(
    tribeId: string,
    name: string,
    isActive: boolean
  ): HTMLElement {
    const tab = document.createElement('button');
    tab.className = `tab${isActive ? ' tab--active' : ''}`;
    tab.dataset.tribeId = tribeId;
    tab.textContent = name;

    tab.addEventListener('click', async () => {
      // Update active state
      this.container
        .querySelectorAll('.tab')
        .forEach(t => t.classList.remove('tab--active'));
      tab.classList.add('tab--active');

      // Update current tribe
      this.currentTribeId = tribeId;

      // Reload timeline
      const currentUser = this.authService.getCurrentUser();
      if (currentUser) {
        await this.updateTimeline(currentUser.pubkey);
      }
    });

    return tab;
  }

  /**
   * Update timeline based on selected tribe
   */
  private async updateTimeline(userPubkey: string): Promise<void> {
    // Get member pubkeys for selected tribe
    const tribePubkeys = getMemberPubkeysInFolder(this.currentTribeId);

    // Destroy existing timeline
    if (this.timeline) {
      this.timeline.destroy();
      this.timeline = null;
    }

    // Create new timeline for the tribe's members
    this.timeline = new Timeline(userPubkey, tribeTimelineConfig(tribePubkeys));

    // Mount timeline
    const timelineContainer = this.container.querySelector(
      '.tribe-view__timeline'
    );
    if (timelineContainer) {
      timelineContainer.innerHTML = '';
      timelineContainer.appendChild(this.timeline.getElement());
    }
  }

  /**
   * Get element
   */
  public getElement(): HTMLElement {
    return this.container;
  }

  /**
   * Destroy view
   */
  public destroy(): void {
    if (this.timeline) {
      this.timeline.destroy();
      this.timeline = null;
    }
    this.container.innerHTML = '';
  }

  /**
   * Pause timeline when navigating away
   */
  public override pause(): void {
    if (this.timeline) {
      this.timeline.pause();
    }
  }

  /**
   * Resume timeline when navigating back
   */
  public override resume(): void {
    if (this.timeline) {
      this.timeline.resume();
    }
  }
}

// ============================================================
// TRIBE MEMBER CARD (UI component for displaying members)
// ============================================================

export interface TribeMemberCardData {
  pubkey: string;
  isPrivate: boolean;
  folderId?: string;
}

export interface TribeMemberCardOptions {
  onDelete: (pubkey: string) => Promise<void>;
  onMove?: (pubkey: string, targetFolderId: string) => Promise<void>;
  moveTargets?: Array<{ id: string; label: string }>;
}

export class TribeMemberCard {
  private data: TribeMemberCardData;
  private options: TribeMemberCardOptions;
  private element: HTMLElement | null = null;
  private userProfileService: UserProfileService;
  private router: Router;

  constructor(data: TribeMemberCardData, options: TribeMemberCardOptions) {
    this.data = data;
    this.options = options;
    this.userProfileService = UserProfileService.getInstance();
    this.router = Router.getInstance();
  }

  public async render(): Promise<HTMLElement> {
    const { pubkey, isPrivate } = this.data;

    // Create card element
    const card = document.createElement('div');
    card.className = 'nn-card';
    card.dataset.tribeMember = '';
    card.dataset.pubkey = pubkey;

    // Fetch user profile
    const profile = await this.userProfileService.getUserProfile(pubkey);
    const username = profile?.name || profile?.display_name || 'Anonymous';
    const profilePic = profile?.picture || '';

    // NIP-05: prefer nip05s from tags, fallback to single nip05 from content
    const nip05s = profile?.nip05s?.length
      ? profile.nip05s
      : profile?.nip05
        ? [profile.nip05]
        : [];
    const nip05Display = nip05s.join(', ');

    card.innerHTML = `
      ${isPrivate ? '<span class="private-badge">🔒</span>' : ''}
      <div class="nn-card__content">
        <div class="avatar">
          ${
            profilePic
              ? `<img class="avatar-img" src="${escapeHtmlAttr(profilePic)}" alt="" loading="lazy" />`
              : '<div class="avatar-img" data-empty></div>'
          }
        </div>
        <div class="info">
          <span class="username">${escapeHtml(username)}</span>
          ${nip05Display ? `<span class="nip05">${escapeHtml(nip05Display)}</span>` : `<span class="pubkey">${escapeHtml(pubkey.slice(0, 8))}...</span>`}
        </div>
        <div class="actions l-row--end-pair">
          <span class="move"></span>
          <button class="delete btn-v2 btn-v2--outline btn-v2--circle" aria-label="${_('Remove member')}" title="${_('Remove member')}">
            ${ICON_TRASH_16}
          </button>
        </div>
      </div>
    `;

    // Bind events
    this.bindEvents(card);

    this.element = card;
    return card;
  }

  private bindEvents(card: HTMLElement): void {
    const { pubkey } = this.data;

    // Click on card navigates to profile
    card.addEventListener('click', () => {
      // Don't navigate if we were dragging
      if (card.dataset.wasDragging === 'true') {
        card.dataset.wasDragging = 'false';
        return;
      }

      // Navigate to profile
      const npub = encodeNpub(pubkey);
      this.router.navigate(`/profile/${npub}`);
    });

    // Delete button
    const deleteBtn = card.querySelector<HTMLButtonElement>('button.delete');
    deleteBtn?.addEventListener('click', async e => {
      e.stopPropagation();
      await this.options.onDelete(pubkey);
      card.remove();
    });
    if (deleteBtn) Tooltip.attach(deleteBtn, _('Delete'));

    // Mount move dropdown (browser only)
    const moveMount = card.querySelector('.move');
    if (
      moveMount &&
      this.options.onMove &&
      this.options.moveTargets &&
      MoveDropdown.shouldShow()
    ) {
      const dropdown = new MoveDropdown({
        targets: this.options.moveTargets,
        ariaLabel: 'Move member',
        onSelect: targetId => this.options.onMove!(pubkey, targetId),
      });
      moveMount.appendChild(dropdown.getElement());
    }
  }

  public getElement(): HTMLElement | null {
    return this.element;
  }

  public getPubkey(): string {
    return this.data.pubkey;
  }
}

// ============================================================
// SYNC HELPERS (used by TribeStorageAdapter and TribeManager)
// ============================================================

interface TribeAdapterSyncDiff {
  added: TribeMember[];
  removed: TribeMember[];
  unchanged: TribeMember[];
  moved: MovedMember[];
}

export interface TribeAdapterSyncFromRelaysResult {
  requiresConfirmation: boolean;
  diff: TribeAdapterSyncDiff;
  relayItems: TribeMember[];
  relayContentWasEmpty: boolean;
  categoryAssignments: Map<string, string> | undefined;
  categories: string[] | undefined;
  relayTimestamp: number;
}

function calculateTribeSyncDiff(
  browserItems: TribeMember[],
  sourceItems: TribeMember[]
): TribeAdapterSyncDiff {
  diagLog('lists', 'calculateTribeSyncDiff', {
    browserCount: browserItems.length,
    sourceCount: sourceItems.length,
  });
  const browserMap = new Map(browserItems.map(item => [item.pubkey, item]));
  const sourceMap = new Map(sourceItems.map(item => [item.pubkey, item]));

  const added = sourceItems.filter(item => !browserMap.has(item.pubkey));
  const removed = browserItems.filter(item => !sourceMap.has(item.pubkey));

  const unchanged: TribeMember[] = [];
  const moved: MovedMember[] = [];

  for (const browserItem of browserItems) {
    const sourceItem = sourceMap.get(browserItem.pubkey);
    if (sourceItem) {
      const browserCategory = browserItem.category || '';
      const sourceCategory = sourceItem.category || '';
      if (browserCategory !== sourceCategory) {
        moved.push({ browserItem, sourceItem });
      } else {
        unchanged.push(browserItem);
      }
    }
  }

  return { added, removed, unchanged, moved };
}

function mergeTribeItems(
  browserItems: TribeMember[],
  newItems: TribeMember[]
): TribeMember[] {
  return mergeByKey(browserItems, newItems, 'pubkey');
}

// ============================================================
// TRIBE STORAGE ADAPTER (self-contained, for AutoSyncService)
// ============================================================

export class TribeStorageAdapter {
  /**
   * Get unique ID for tribe member (pubkey)
   */
  getItemId(item: TribeMember): string {
    return item.pubkey;
  }

  /**
   * Get browser items (members from localStorage)
   */
  getBrowserItems(): TribeMember[] {
    return getMembers();
  }

  /**
   * Set browser items and emit event
   */
  setBrowserItems(items: TribeMember[]): void {
    setMembers(items);
    eventBus.emit('tribe:updated');
  }

  /**
   * File Storage - read from file
   */
  async getFileItems(): Promise<TribeMember[]> {
    try {
      return await getFileMembers();
    } catch (error) {
      logger.error(
        'TribeStorageAdapter',
        `Failed to read from file: ${String(error)}`
      );
      throw error;
    }
  }

  /**
   * File Storage - save to file
   */
  async setFileItems(_items: TribeMember[]): Promise<void> {
    try {
      await saveToFile();
    } catch (error) {
      logger.error(
        'TribeStorageAdapter',
        `Failed to write to file: ${String(error)}`
      );
      throw error;
    }
  }

  /**
   * Restore folder data from file to per-account storage
   */
  async restoreFolderDataFromFile(): Promise<void> {
    try {
      await restoreFolderDataOnly();
    } catch (error) {
      logger.error(
        'TribeStorageAdapter',
        `Failed to restore folder data: ${String(error)}`
      );
    }
  }

  /**
   * Relay Storage - fetch from relays
   */
  async fetchFromRelays(): Promise<{
    items: TribeMember[];
    relayContentWasEmpty: boolean;
    categoryAssignments?: Map<string, string>;
    categories?: string[];
    relayTimestamp: number;
  }> {
    try {
      return await fetchFromRelays();
    } catch (error) {
      logger.error(
        'TribeStorageAdapter',
        `Failed to fetch from relays: ${String(error)}`
      );
      throw error;
    }
  }

  /**
   * Relay Storage - publish to relays
   */
  async publishToRelays(_items: TribeMember[]): Promise<void> {
    try {
      await publishToRelays();
    } catch (error) {
      logger.error(
        'TribeStorageAdapter',
        `Failed to publish to relays: ${String(error)}`
      );
      throw error;
    }
  }

  // Sync helper methods (for AutoSyncService)
  async syncFromRelays(): Promise<TribeAdapterSyncFromRelaysResult> {
    // Snapshot browser state BEFORE fetch (fetch takes 2-10s, user could change list meanwhile)
    const browserItems = this.getBrowserItems();
    diagLog('lists', 'TribeStorageAdapter.syncFromRelays: browserItems', {
      count: browserItems.length,
      items: browserItems.map(m => ({
        pubkey: m.pubkey.slice(0, 8),
        category: m.category,
      })),
    });
    const fetchResult = await this.fetchFromRelays();
    diagLog('lists', 'TribeStorageAdapter.syncFromRelays: fetchResult', {
      itemCount: fetchResult.items.length,
      relayContentWasEmpty: fetchResult.relayContentWasEmpty,
      categories: fetchResult.categories,
    });
    const diff = calculateTribeSyncDiff(browserItems, fetchResult.items);

    // Use full state comparison (checks ALL differences, not just added/removed/moved)
    const requiresConfirmation = hasAnyDifference(
      fetchResult.items,
      fetchResult.categories
    );
    diagLog('lists', 'TribeStorageAdapter.syncFromRelays: result', {
      added: diff.added.length,
      removed: diff.removed.length,
      unchanged: diff.unchanged.length,
      moved: diff.moved.length,
      requiresConfirmation,
    });

    return {
      requiresConfirmation,
      diff,
      relayItems: fetchResult.items,
      relayContentWasEmpty: fetchResult.relayContentWasEmpty,
      categoryAssignments: fetchResult.categoryAssignments,
      categories: fetchResult.categories,
      relayTimestamp: fetchResult.relayTimestamp,
    };
  }

  applySyncFromRelays(
    strategy: 'merge' | 'overwrite',
    relayItems: TribeMember[]
  ): void {
    if (strategy === 'overwrite') {
      this.setBrowserItems(relayItems);
    } else {
      this.setBrowserItems(mergeTribeItems(this.getBrowserItems(), relayItems));
    }
  }
}
