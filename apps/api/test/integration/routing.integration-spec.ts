import { BadRequestException, NotFoundException } from '@nestjs/common';
import { Pool } from 'pg';
import { PrismaService } from '../../src/prisma/prisma.service';
import { RoutingService } from '../../src/routing/routing.service';
import { RouteMode } from '../../src/routing/dto/route-request.dto';
import {
  getIntegrationDatabaseUrl,
  resetSchema,
  seedGraph,
  EdgeSeed,
  NodeSeed,
} from './test-db';

/**
 * Runs RoutingService against a real PostGIS + pgRouting database with a tiny
 * hand-built graph where each routing mode has a different, known best path.
 *
 *   Component 1 (A->B is short but steep; A-C-B is longer, flat and "safe"):
 *
 *        C
 *       / \      A-B : 100m, +10% slope, scoreTipo 2.5 / scoreFinal 3.0
 *      A---B     A-C, C-B : 60m each, flat, score 1.0
 *
 *   Component 2 (oneway): D->E is oneway (100m); D-F-E is a 300m two-way detour.
 *   Component 3: G-H, disconnected from everything else.
 */

const NODES: NodeSeed[] = [
  { id: 1, lon: -70.65, lat: -33.45 }, // A
  { id: 2, lon: -70.649, lat: -33.45 }, // B
  { id: 3, lon: -70.6495, lat: -33.4496 }, // C
  { id: 4, lon: -70.64, lat: -33.45 }, // D
  { id: 5, lon: -70.639, lat: -33.45 }, // E
  { id: 6, lon: -70.6395, lat: -33.4515 }, // F
  { id: 7, lon: -70.62, lat: -33.45 }, // G
  { id: 8, lon: -70.619, lat: -33.45 }, // H
];

const EDGES: EdgeSeed[] = [
  {
    from: 1,
    to: 2,
    lengthM: 100,
    pendientePct: 10,
    scoreTipo: 2.5,
    scoreFinal: 3.0,
  },
  { from: 1, to: 3, lengthM: 60, scoreTipo: 1.0, scoreFinal: 1.0 },
  { from: 3, to: 2, lengthM: 60, scoreTipo: 1.0, scoreFinal: 1.0 },
  {
    from: 4,
    to: 5,
    lengthM: 100,
    scoreTipo: 1.0,
    scoreFinal: 1.0,
    oneway: true,
  },
  { from: 4, to: 6, lengthM: 150, scoreTipo: 1.0, scoreFinal: 1.0 },
  { from: 6, to: 5, lengthM: 150, scoreTipo: 1.0, scoreFinal: 1.0 },
  { from: 7, to: 8, lengthM: 100, scoreTipo: 1.0, scoreFinal: 1.0 },
];

// ~5m away from the node, so snapping has a small but non-zero distance.
const near = (id: number) => {
  const n = NODES.find((x) => x.id === id)!;
  return { lon: n.lon + 0.00005, lat: n.lat + 0.00005 };
};

describe('RoutingService against real pgRouting', () => {
  let pool: Pool;
  let prisma: PrismaService;
  let service: RoutingService;
  const edgeIds = new Map<string, number>();

  const edgeId = (from: number, to: number) => edgeIds.get(`${from}-${to}`)!;

  const route = (from: number, to: number, mode: RouteMode) =>
    service.calculateRoute({ origin: near(from), destination: near(to), mode });

  const routeEdges = async (from: number, to: number, mode: RouteMode) =>
    (await route(from, to, mode)).segmentDetails.map((s) => s.edgeId);

  const report = (
    from: number,
    to: number,
    type: string,
    condition: string,
    createdAt = new Date(),
  ) =>
    pool.query(
      `INSERT INTO tramos_calidad ("edgeId", type, condition, created_at) VALUES ($1, $2, $3, $4)`,
      [edgeId(from, to), type, condition, createdAt],
    );

  beforeAll(async () => {
    const url = getIntegrationDatabaseUrl();
    process.env.DATABASE_URL = url;
    pool = new Pool({ connectionString: url });

    await resetSchema(pool);
    await seedGraph(pool, NODES, EDGES);

    const { rows } = await pool.query<{
      id: number;
      sourceId: string;
      targetId: string;
    }>(`SELECT id, "sourceId", "targetId" FROM edges`);
    for (const r of rows) edgeIds.set(`${r.sourceId}-${r.targetId}`, r.id);

    prisma = new PrismaService();
    await prisma.onModuleInit();
    service = new RoutingService(prisma);
  });

  afterAll(async () => {
    await prisma?.onModuleDestroy();
    await pool?.end();
  });

  beforeEach(async () => {
    await pool.query('DELETE FROM tramos_calidad');
  });

  describe('mode selection', () => {
    it('short takes the direct steep edge', async () => {
      const result = await route(1, 2, RouteMode.SHORT);
      expect(result.segmentDetails.map((s) => s.edgeId)).toEqual([
        edgeId(1, 2),
      ]);
      expect(result.distanceMeters).toBe(100);
    });

    it('flat avoids the uphill edge and takes the longer flat detour', async () => {
      const result = await route(1, 2, RouteMode.FLAT);
      expect(result.segmentDetails.map((s) => s.edgeId)).toEqual([
        edgeId(1, 3),
        edgeId(3, 2),
      ]);
      expect(result.distanceMeters).toBe(120);
    });

    it('flat in the downhill direction takes the direct edge (slope sign flips)', async () => {
      expect(await routeEdges(2, 1, RouteMode.FLAT)).toEqual([edgeId(1, 2)]);
    });

    it('safe prefers the higher-quality OSM-scored detour', async () => {
      expect(await routeEdges(1, 2, RouteMode.SAFE)).toEqual([
        edgeId(1, 3),
        edgeId(3, 2),
      ]);
    });

    it('balanced falls back to scoreFinal when nothing is enriched', async () => {
      expect(await routeEdges(1, 2, RouteMode.BALANCED)).toEqual([
        edgeId(1, 3),
        edgeId(3, 2),
      ]);
    });
  });

  describe('TramoCalidad enrichment', () => {
    it('a poor unprotected report on the detour flips safe mode to the direct edge', async () => {
      // AC cost = 60 * (2.5 * 1.5) = 225; detour = 285 > direct 100 * 2.5 = 250.
      await report(1, 3, 'unprotected', 'poor');
      expect(await routeEdges(1, 2, RouteMode.SAFE)).toEqual([edgeId(1, 2)]);
    });

    it('marks only reported edges as enriched', async () => {
      await report(1, 3, 'protected', 'good');
      const result = await route(1, 2, RouteMode.SAFE);
      expect(
        result.segmentDetails.map((s) => [s.edgeId, Boolean(s.enriched)]),
      ).toEqual([
        [edgeId(1, 3), true],
        [edgeId(3, 2), false],
      ]);
    });

    it('uses the most recent report for an edge', async () => {
      await report(1, 3, 'unprotected', 'poor', new Date('2026-01-01'));
      await report(1, 3, 'protected', 'good', new Date('2026-06-01'));
      // Latest wins (score 1.0), so the detour stays cheapest.
      expect(await routeEdges(1, 2, RouteMode.SAFE)).toEqual([
        edgeId(1, 3),
        edgeId(3, 2),
      ]);
    });

    it('a good protected report on the steep edge does not make balanced take it', async () => {
      // Balanced combines score and slope: 100 * 1.0 * (1 + 10/5) = 300 > 120.
      await report(1, 2, 'protected', 'good');
      expect(await routeEdges(1, 2, RouteMode.BALANCED)).toEqual([
        edgeId(1, 3),
        edgeId(3, 2),
      ]);
    });
  });

  describe('oneway handling', () => {
    it('uses the oneway edge in its allowed direction', async () => {
      const result = await route(4, 5, RouteMode.SHORT);
      expect(result.segmentDetails.map((s) => s.edgeId)).toEqual([
        edgeId(4, 5),
      ]);
      expect(result.distanceMeters).toBe(100);
    });

    it('detours around the oneway edge when going against it', async () => {
      const result = await route(5, 4, RouteMode.SHORT);
      expect(result.segmentDetails.map((s) => s.edgeId)).toEqual([
        edgeId(6, 5),
        edgeId(4, 6),
      ]);
      expect(result.distanceMeters).toBe(300);
    });
  });

  describe('error cases', () => {
    it('throws NotFound between disconnected components', async () => {
      await expect(route(1, 7, RouteMode.SHORT)).rejects.toThrow(
        NotFoundException,
      );
    });

    it('rejects a point farther than 500m from the network', async () => {
      await expect(
        service.calculateRoute({
          origin: { lon: -70.6, lat: -33.45 },
          destination: near(2),
          mode: RouteMode.SHORT,
        }),
      ).rejects.toThrow(BadRequestException);
    });

    it('rejects origin and destination that snap to the same node', async () => {
      await expect(
        service.calculateRoute({
          origin: near(1),
          destination: { lon: near(1).lon + 0.00001, lat: near(1).lat },
          mode: RouteMode.SHORT,
        }),
      ).rejects.toThrow(BadRequestException);
    });
  });

  it.each(Object.values(RouteMode))(
    'returns well-formed LineString geometry in %s mode',
    async (mode) => {
      const result = await route(1, 2, mode);
      expect(result.mode).toBe(mode);
      expect(result.segments).toBe(result.segmentDetails.length);
      for (const s of result.segmentDetails) {
        expect(s.geometry.type).toBe('LineString');
        expect(s.lengthMeters).toBeGreaterThan(0);
      }
    },
  );
});
