/**
 * Known gaps between Grimmory's published OpenAPI document and what its backend
 * and its own web client really use. Everything that is not in the document and
 * not listed here is denied by the WAF, so keep entries as narrow as possible.
 *
 * Every entry must match at least one operation. If upstream renames or removes
 * an endpoint the generator fails instead of silently dropping the entry.
 */

export type QueryParamOverride = {
  reason: string;
  method: "get";
  path: RegExp;
  params: Record<string, Record<string, unknown>>;
};

const JWT = {
  type: "string",
  // Empty is allowed: the client sends `token=` while it has no session yet.
  pattern: "^([A-Za-z0-9_-]+\\.[A-Za-z0-9_-]+\\.[A-Za-z0-9_-]+)?$",
};
const TEXT = { type: "string" };
const INT = { type: "integer", format: "int64", minimum: 0 };

export const QUERY_PARAM_OVERRIDES: QueryParamOverride[] = [
  {
    reason: "QueryParameterJwtFilter: <img>/<audio>/download URLs cannot send an Authorization header",
    method: "get",
    path: /^\/api\/v1\/(media\/|cbx\/|custom-fonts\/\{\w+\}\/file$|epub\/\{\w+\}\/file\/|audiobooks\/\{\w+\}\/(stream|cover|track\/\{\w+\}\/stream)|books\/\{\w+\}\/(download|download-all|files\/\{\w+\}\/download)$)/,
    params: { token: JWT },
  },
  {
    reason: "Audiobook player bypasses the Angular service worker",
    method: "get",
    path: /^\/api\/v1\/audiobooks\/\{\w+\}\/(stream|cover|track\/\{\w+\}\/stream)/,
    params: { "ngsw-bypass": { type: "string", enum: ["true"] } },
  },
  {
    reason: "Cache buster on author photos",
    method: "get",
    path: /^\/api\/v1\/media\/author\/\{\w+\}\/photo$/,
    params: { t: INT },
  },
  {
    reason: "Browse endpoints hide their Pageable from the document",
    method: "get",
    path: /^\/api\/v1\/(books|authors)\/(page|facets\/\{\w+\})$/,
    params: { page: INT, size: INT },
  },
  {
    reason: "Browse endpoints hide facet_logic from the document",
    method: "get",
    path: /^\/api\/v1\/(books|authors)\/(page|ids|facets|facets\/\{\w+\})$/,
    params: { facet_logic: TEXT },
  },
  {
    reason: "OpdsFeedService reads these with request.getParameter()",
    method: "get",
    path: /^\/api\/v1\/opds\/catalog$/,
    params: { q: TEXT, author: TEXT, series: TEXT, libraryId: INT, shelfId: INT, magicShelfId: INT, shelfIds: { type: "string", pattern: "^[0-9, ]*$" } },
  },
  {
    reason: "OpdsFeedService pagination",
    method: "get",
    path: /^\/api\/v1\/opds\/(catalog|recent|authors|series)$/,
    params: { page: INT, size: INT },
  },
  {
    reason: "KomgaCleanInterceptor",
    method: "get",
    path: /^\/komga\/api\//,
    params: { clean: { type: "string", pattern: "^(true|false)?$" } },
  },
];

const BOOL = { type: "boolean" };
/** Any value. The names below it are not checked either. */
const ANY = {};

/**
 * Properties the web client sends although the backend does not know them. Jackson
 * ignores unknown properties, but the allowlist would deny the whole request.
 */
export const SCHEMA_OVERRIDES: Record<string, Record<string, Record<string, unknown>>> = {
  BookMetadata: { audiobookCover: ANY, reviewCount: INT, providerBookId: TEXT, reviews: ANY, coverUpdatedOnLocked: BOOL },
  AudiobookMetadata: { narrator: TEXT, abridged: BOOL, narratorLocked: BOOL, abridgedLocked: BOOL },
  BookViewerSettings: { epubSettings: ANY },
  PdfViewerPreferences: { scrollLayout: TEXT },
  EbookViewerPreferences: { tapToTurnPage: BOOL },
  CbxViewerPreferences: { pageSplitOption: TEXT, brightness: { type: "number" }, emulateBook: BOOL, clickToPaginate: BOOL, autoCloseMenu: BOOL },
  CreateLibraryRequest: { id: INT, fileNamingPattern: TEXT, sort: ANY },
  ShelfCreateRequest: { sort: ANY, userId: INT, bookCount: INT, systemKey: TEXT },
  CreateEmailProviderRequest: { id: INT, userId: INT, isEditing: BOOL, defaultProvider: BOOL },
  CreateEmailRecipientRequest: { id: INT, isEditing: BOOL },
  Permissions: { canManageEmailConfig: BOOL, demoUser: BOOL, canBulkResetGrimmoryReadProgress: BOOL },
};

/** Argument names that cannot be expressed as an OpenAPI parameter. Values stay unchecked by the allowlist. */
export const ARG_NAME_OVERRIDES = [
  {
    reason: "Cache buster on the version endpoints (OAShield drops the name `_`)",
    method: "GET",
    path: /^\/api\/v1\/version(\/|$)/,
    pattern: "_",
  },
  {
    reason: "UrlHelperService appends the cover's update time as a bare `?<timestamp>`",
    method: "GET",
    path: /^\/api\/v1\/media\/book\/\{\w+\}\/(cover|thumbnail|audiobook-cover|audiobook-thumbnail)$/,
    // Coraza also checks a copy of the name with "." replaced by "_"
    pattern: "\\d{4}-\\d{2}-\\d{2}T[0-9:._]{5,20}(?:Z|[ +-][0-9:]{2,6})?",
  },
];

/** Path parameters that span several segments (`{*filePath}` in Spring). */
export const MULTI_SEGMENT_PATHS = ["/api/v1/epub/{bookId}/file/{filePath}"];
