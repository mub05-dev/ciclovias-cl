import { readdirSync, readFileSync } from 'fs';
import { join } from 'path';
import { Pool } from 'pg';

const REPO_ROOT = join(__dirname, '..', '..', '..', '..');
const MIGRATIONS_DIR = join(REPO_ROOT, 'packages/database/prisma/migrations');
const PIPELINE_SQL_DIR = join(REPO_ROOT, 'apps/pipeline/scripts/sql');

/**
 * Returns the integration database URL, refusing anything that is not clearly
 * a throwaway test database: setup drops and recreates the application tables.
 */
export function getIntegrationDatabaseUrl(): string {
  const url = process.env.INTEGRATION_DATABASE_URL;
  if (!url) {
    throw new Error(
      'INTEGRATION_DATABASE_URL is not set. Point it at a throwaway pgRouting database whose name ends in "_test".',
    );
  }
  const dbName = new URL(url).pathname.replace(/^\//, '');
  if (!dbName.endsWith('_test')) {
    throw new Error(
      `Refusing to run integration tests against database "${dbName}": its name must end in "_test".`,
    );
  }
  return url;
}

const read = (path: string) => readFileSync(path, 'utf-8');

/**
 * Rebuilds the schema exactly as production needs it, using the real files in
 * the repo (Prisma migrations + the manual pipeline SQL), so schema drift
 * between those files and RoutingService is caught here.
 */
export async function resetSchema(pool: Pool): Promise<void> {
  await pool.query(`
    DROP FUNCTION IF EXISTS snap_to_nearest_node(double precision, double precision);
    DROP TABLE IF EXISTS tramos_calidad, jobs_ingesta, edges, nodes, edges_vertices_pgr CASCADE;
    CREATE EXTENSION IF NOT EXISTS postgis;
    CREATE EXTENSION IF NOT EXISTS pgrouting;
  `);

  const migrations = readdirSync(MIGRATIONS_DIR, { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .map((d) => d.name)
    .sort();
  for (const name of migrations) {
    await pool.query(read(join(MIGRATIONS_DIR, name, 'migration.sql')));
  }

  // Applied by hand in the real database (not a Prisma migration).
  await pool.query(read(join(PIPELINE_SQL_DIR, 'rename_tramo_calidad.sql')));
}

export interface NodeSeed {
  id: number;
  lon: number;
  lat: number;
}

export interface EdgeSeed {
  from: number;
  to: number;
  lengthM: number;
  pendientePct?: number;
  scoreTipo: number;
  scoreFinal: number;
  oneway?: boolean;
  onewayInvertido?: boolean;
  highway?: string;
}

/** Inserts the graph, then builds pgRouting topology and the snap function. */
export async function seedGraph(
  pool: Pool,
  nodes: NodeSeed[],
  edges: EdgeSeed[],
): Promise<void> {
  for (const n of nodes) {
    await pool.query(
      `INSERT INTO nodes (id, lat, lon, geom)
       VALUES ($1, $2, $3, ST_SetSRID(ST_MakePoint($3, $2), 4326))`,
      [n.id, n.lat, n.lon],
    );
  }

  const byId = new Map(nodes.map((n) => [n.id, n]));
  for (const e of edges) {
    const a = byId.get(e.from)!;
    const b = byId.get(e.to)!;
    await pool.query(
      `INSERT INTO edges
         ("sourceId", "targetId", highway, "lengthM", geom, "pendientePct",
          "scoreTipo", "scoreFinal", oneway, oneway_invertido)
       VALUES ($1, $2, $3, $4,
         ST_SetSRID(ST_MakeLine(ST_MakePoint($5, $6), ST_MakePoint($7, $8)), 4326),
         $9, $10, $11, $12, $13)`,
      [
        e.from,
        e.to,
        e.highway ?? 'residential',
        e.lengthM,
        a.lon,
        a.lat,
        b.lon,
        b.lat,
        e.pendientePct ?? 0,
        e.scoreTipo,
        e.scoreFinal,
        e.oneway ?? false,
        e.onewayInvertido ?? false,
      ],
    );
  }

  await pool.query(
    `SELECT pgr_createTopology('edges', 0.00001, 'geom', 'id', 'source', 'target')`,
  );
  await pool.query(read(join(PIPELINE_SQL_DIR, 'snap_to_nearest_node.sql')));
}
