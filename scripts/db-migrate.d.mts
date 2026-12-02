export declare const BASELINE: "0_baseline";
export type MigrationStep = "push" | "resolve-baseline" | "deploy";
export type DatabaseState = { hasAppTables: boolean; hasMigrationsTable: boolean; baselineApplied: boolean; failed?: string[] };
export declare function planMigration(state: DatabaseState): MigrationStep[];
export declare function failedMigrationsError(failed: string[]): string | null;
export declare function inspectDatabase(client: {
  query: (sql: string, params?: unknown[]) => Promise<{ rows: any[]; rowCount: number | null }>;
}): Promise<Required<DatabaseState>>;
export declare function legacyPushSchema(schema: string): string;
export declare function pgConnectionString(url: string): string;
export declare function main(): Promise<void>;
