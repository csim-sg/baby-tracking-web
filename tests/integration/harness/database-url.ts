import { Pool } from "pg";

export function databaseUrl(base: string, database: string): string {
  const url = new URL(base);
  url.pathname = `/${database}`;
  return url.toString();
}

export function adminPool(base: string): Pool {
  return new Pool({ connectionString: base, max: 1 });
}
