import type { ConnectWiseReadOnlyClient } from './client.js';
import { cwEquals, cwLike, cwNotIn, joinConditions } from './conditions.js';

export interface CachedBoard {
  id: number;
  name: string;
  projectFlag?: boolean;
  inactiveFlag?: boolean;
  location?: { id?: number; name?: string };
  department?: { id?: number; name?: string };
}

export interface CachedMember {
  id: number;
  identifier: string;
  firstName?: string;
  lastName?: string;
  title?: string;
  primaryEmail?: string;
  licenseClass?: string;
  inactiveFlag?: boolean;
  dailyCapacity?: number;
  hourlyCost?: number;
  requireTimeSheetEntryFlag?: boolean;
  includeInUtilizationReportingFlag?: boolean;
  defaultDepartment?: { id?: number; name?: string };
  defaultLocation?: { id?: number; name?: string };
}

export interface ResolvedCompany {
  id: number;
  identifier?: string;
  name: string;
  status?: { id?: number; name?: string };
}

export interface CachedReportName {
  name: string;
}

export interface CachedCustomField {
  id: number;
  caption?: string;
  screenId?: string;
  podId?: number;
  fieldTypeIdentifier?: string;
  entryTypeIdentifier?: string;
  requiredFlag?: boolean;
  readOnlyFlag?: boolean;
  helpText?: string;
  options?: Array<{ id?: number; caption?: string; defaultFlag?: boolean }>;
}

export interface CachedBoardStatus {
  id: number;
  name: string;
  sortOrder?: number;
  closedStatus?: boolean;
  defaultFlag?: boolean;
  escalationStatus?: string;
  inactive?: boolean;
}

/**
 * Cached lookup & fuzzy name-to-ID resolver for ConnectWise entities
 * (boards, active members, companies, and available reports).
 */
export class ConnectWiseEntityResolver {
  private readonly client: ConnectWiseReadOnlyClient;

  constructor(client: ConnectWiseReadOnlyClient) {
    this.client = client;
  }

  async getActiveBoards(options?: {
    projectFlag?: boolean;
    bypassCache?: boolean;
  }): Promise<CachedBoard[]> {
    const { value: allBoards } = await this.client.getCached(
      'lookup:service/boards:active',
      async () => {
        const res = await this.client.getAll<CachedBoard>({
          path: '/service/boards',
          conditions: cwEquals('inactiveFlag', false),
          fields: 'id,name,projectFlag,inactiveFlag,location,department',
          orderBy: 'name asc',
          pageSize: 250,
          maxPages: 5,
        });
        return res.data;
      },
      { persistentTtlMs: 30 * 60_000, bypassCache: options?.bypassCache }
    );

    if (options?.projectFlag === undefined) return allBoards;
    return allBoards.filter((b) => Boolean(b.projectFlag) === options.projectFlag);
  }

  async getActiveMembers(options?: { bypassCache?: boolean }): Promise<CachedMember[]> {
    const { value } = await this.client.getCached(
      'lookup:system/members:active',
      async () => {
        const res = await this.client.getAll<CachedMember>({
          path: '/system/members',
          conditions: cwEquals('inactiveFlag', false),
          fields: [
            'id',
            'identifier',
            'firstName',
            'lastName',
            'title',
            'primaryEmail',
            'licenseClass',
            'inactiveFlag',
            'dailyCapacity',
            'hourlyCost',
            'requireTimeSheetEntryFlag',
            'includeInUtilizationReportingFlag',
            'defaultDepartment',
            'defaultLocation',
          ].join(','),
          orderBy: 'identifier asc',
          pageSize: 250,
          maxPages: 5,
        });
        return res.data;
      },
      { persistentTtlMs: 20 * 60_000, bypassCache: options?.bypassCache }
    );
    return value;
  }

  async getAvailableReports(options?: { bypassCache?: boolean }): Promise<CachedReportName[]> {
    const { value } = await this.client.getCached(
      'lookup:system/reports',
      async () => {
        const res = await this.client.get<CachedReportName[]>({
          path: '/system/reports',
          pageSize: 500,
        });
        return Array.isArray(res.data) ? res.data : [];
      },
      { persistentTtlMs: 60 * 60_000, bypassCache: options?.bypassCache }
    );
    return value;
  }

  async getCustomFields(options?: {
    screenId?: string;
    bypassCache?: boolean;
  }): Promise<CachedCustomField[]> {
    const { value } = await this.client.getCached(
      'lookup:system/userDefinedFields',
      async () => {
        const res = await this.client.getAll<CachedCustomField>({
          path: '/system/userDefinedFields',
          fields:
            'id,caption,screenId,podId,fieldTypeIdentifier,entryTypeIdentifier,requiredFlag,readOnlyFlag,helpText,options',
          orderBy: 'screenId asc, caption asc',
          pageSize: 250,
          maxPages: 6,
        });
        return res.data;
      },
      { persistentTtlMs: 60 * 60_000, bypassCache: options?.bypassCache }
    );

    if (!options?.screenId?.trim()) return value;
    const target = options.screenId.trim().toLowerCase();
    return value.filter((f) => f.screenId?.toLowerCase() === target);
  }

  async getBoardStatuses(
    boardId: number,
    options?: { bypassCache?: boolean }
  ): Promise<CachedBoardStatus[]> {
    const { value } = await this.client.getCached(
      `lookup:service/boards/${boardId}/statuses`,
      async () => {
        const res = await this.client.getAll<CachedBoardStatus>({
          path: '/service/boards/{parentId}/statuses',
          pathParams: { parentId: boardId },
          conditions: cwEquals('inactive', false),
          fields: 'id,name,sortOrder,closedStatus,defaultFlag,escalationStatus,inactive',
          orderBy: 'sortOrder asc',
          pageSize: 200,
          maxPages: 2,
        });
        return res.data;
      },
      { persistentTtlMs: 30 * 60_000, bypassCache: options?.bypassCache }
    );
    return value;
  }

  async resolveBoard(input: {
    boardId?: number;
    boardName?: string;
    projectFlag?: boolean;
  }): Promise<CachedBoard> {
    const boards = await this.getActiveBoards({ projectFlag: input.projectFlag });

    if (input.boardId !== undefined) {
      const found = boards.find((b) => b.id === input.boardId);
      if (found) return found;
      // Fallback: fetch directly (may be inactive board)
      const direct = await this.client.get<CachedBoard>({
        path: '/service/boards/{id}',
        pathParams: { id: input.boardId },
        fields: 'id,name,projectFlag,inactiveFlag,location,department',
      });
      return direct.data;
    }

    const query = input.boardName?.trim();
    if (!query) {
      throw new Error('Provide either boardId or boardName.');
    }

    const lower = query.toLowerCase();
    const exact = boards.find((b) => b.name.toLowerCase() === lower);
    if (exact) return exact;

    const partials = boards.filter((b) => b.name.toLowerCase().includes(lower));
    if (partials.length === 1) return partials[0]!;
    if (partials.length > 1) {
      const names = partials
        .slice(0, 8)
        .map((b) => `${b.name} (id=${b.id})`)
        .join(', ');
      throw new Error(
        `Multiple boards match "${query}": ${names}. Pass exact boardName or boardId.`
      );
    }

    const available = boards
      .slice(0, 12)
      .map((b) => b.name)
      .join(', ');
    throw new Error(
      `No active board matched "${query}". Available boards include: ${available || 'none'}.`
    );
  }

  async resolveMember(input: {
    memberId?: number;
    memberIdentifier?: string;
    memberSearch?: string;
  }): Promise<CachedMember> {
    const members = await this.getActiveMembers();

    if (input.memberId !== undefined) {
      const found = members.find((m) => m.id === input.memberId);
      if (found) return found;
      const direct = await this.client.get<CachedMember>({
        path: '/system/members/{id}',
        pathParams: { id: input.memberId },
        fields:
          'id,identifier,firstName,lastName,title,primaryEmail,licenseClass,inactiveFlag,dailyCapacity,requireTimeSheetEntryFlag,includeInUtilizationReportingFlag,defaultDepartment,defaultLocation',
      });
      return direct.data;
    }

    const query = (input.memberIdentifier ?? input.memberSearch)?.trim();
    if (!query) {
      throw new Error('Provide memberId, memberIdentifier, or memberSearch.');
    }

    const lower = query.toLowerCase();

    const exactIdentifier = members.find((m) => m.identifier.toLowerCase() === lower);
    if (exactIdentifier) return exactIdentifier;

    const exactFullName = members.find(
      (m) => `${m.firstName ?? ''} ${m.lastName ?? ''}`.trim().toLowerCase() === lower
    );
    if (exactFullName) return exactFullName;

    const partials = members.filter((m) => {
      const fullName = `${m.firstName ?? ''} ${m.lastName ?? ''}`.trim().toLowerCase();
      return (
        m.identifier.toLowerCase().includes(lower) ||
        fullName.includes(lower) ||
        (m.primaryEmail?.toLowerCase().includes(lower) ?? false)
      );
    });

    if (partials.length === 1) return partials[0]!;
    if (partials.length > 1) {
      const list = partials
        .slice(0, 8)
        .map((m) => `${m.identifier} (${m.firstName ?? ''} ${m.lastName ?? ''}, id=${m.id})`)
        .join(', ');
      throw new Error(
        `Multiple active members match "${query}": ${list}. Pass exact memberIdentifier or memberId.`
      );
    }

    throw new Error(`No active member matched "${query}". Use cw_list_members to browse staff.`);
  }

  /**
   * Resolves board-name substring exclusion patterns (e.g. ["Alerts", "Patching"]) into a
   * server-side ConnectWise condition (`board/id not in (...)`) using the cached boards list.
   * Eliminates 60-90% wasted alert/patching API traffic and avoids premature pagination caps.
   */
  async buildExcludeBoardCondition(
    excludeBoards?: string[],
    options?: { projectFlag?: boolean }
  ): Promise<string | undefined> {
    if (!excludeBoards || excludeBoards.length === 0) return undefined;
    const patterns = excludeBoards.map((p) => p.trim().toLowerCase()).filter(Boolean);
    if (patterns.length === 0) return undefined;

    try {
      const boards = await this.getActiveBoards({ projectFlag: options?.projectFlag ?? false });
      const excludedIds = boards
        .filter((b) => {
          const lower = b.name.toLowerCase();
          return patterns.some((pat) => lower.includes(pat));
        })
        .map((b) => b.id);
      if (excludedIds.length === 0) return undefined;
      return cwNotIn('board/id', excludedIds);
    } catch {
      return undefined;
    }
  }

  async resolveCompany(input: {
    companyId?: number;
    companyName?: string;
  }): Promise<ResolvedCompany> {
    if (input.companyId !== undefined) {
      const { value } = await this.client.getCached(
        `lookup:company:id:${input.companyId}`,
        async () => {
          const res = await this.client.get<ResolvedCompany>({
            path: '/company/companies/{id}',
            pathParams: { id: input.companyId! },
            fields: 'id,identifier,name,status',
          });
          return res.data;
        },
        { ttlMs: 300_000, persistentTtlMs: 30 * 60_000 }
      );
      return value;
    }

    const query = input.companyName?.trim();
    if (!query) {
      throw new Error('Provide either companyId or companyName.');
    }

    const cacheKey = `lookup:company:name:${query.toLowerCase()}`;
    const { value } = await this.client.getCached(
      cacheKey,
      async () => {
        // Try exact name match first
        const exactRes = await this.client.get<ResolvedCompany[]>({
          path: '/company/companies',
          conditions: joinConditions([cwEquals('name', query), cwEquals('deletedFlag', false)]),
          fields: 'id,identifier,name,status',
          pageSize: 5,
        });
        if (Array.isArray(exactRes.data) && exactRes.data.length === 1) {
          return exactRes.data[0]!;
        }

        // Fallback: fuzzy substring match
        const fuzzyRes = await this.client.get<ResolvedCompany[]>({
          path: '/company/companies',
          conditions: joinConditions([cwLike('name', query), cwEquals('deletedFlag', false)]),
          fields: 'id,identifier,name,status',
          orderBy: 'name asc',
          pageSize: 10,
        });

        const matches = Array.isArray(fuzzyRes.data) ? fuzzyRes.data : [];
        const lower = query.toLowerCase();
        const caseExact = matches.find((c) => c.name.toLowerCase() === lower);
        if (caseExact) return caseExact;

        if (matches.length === 1) return matches[0]!;
        if (matches.length > 1) {
          const list = matches
            .slice(0, 8)
            .map((c) => `${c.name} (id=${c.id})`)
            .join(', ');
          throw new Error(
            `Multiple companies match "${query}": ${list}. Pass exact companyName or companyId.`
          );
        }

        throw new Error(
          `No active company matched "${query}". Use cw_list_companies to search companies.`
        );
      },
      { ttlMs: 300_000, persistentTtlMs: 30 * 60_000 }
    );
    return value;
  }

  async searchCompaniesForCompletion(prefix: string, limit = 25): Promise<ResolvedCompany[]> {
    const trimmed = prefix.trim();
    const { value } = await this.client.getCached(
      'lookup:company/companies:directory',
      async () => {
        const res = await this.client.getAll<ResolvedCompany>({
          path: '/company/companies',
          conditions: cwEquals('deletedFlag', false),
          fields: 'id,identifier,name,status',
          orderBy: 'name asc',
          pageSize: 1000,
          maxPages: 2,
        });
        return res.data;
      },
      { ttlMs: 10 * 60_000, persistentTtlMs: 30 * 60_000 }
    );
    const lower = trimmed.toLowerCase();
    const filtered = lower
      ? value.filter(
          (c) =>
            c.name.toLowerCase().includes(lower) ||
            (c.identifier?.toLowerCase().includes(lower) ?? false)
        )
      : value;
    return filtered.slice(0, limit);
  }
}
