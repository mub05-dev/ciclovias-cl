import { Test } from '@nestjs/testing';
import { BadRequestException, NotFoundException } from '@nestjs/common';
import { RoutingService } from './routing.service';
import { PrismaService } from '../prisma/prisma.service';
import { RouteMode, RouteRequestDto } from './dto/route-request.dto';

type Snap = { nodo_id: bigint; distancia_metros: number };

const request = (mode: RouteMode = RouteMode.SHORT): RouteRequestDto => ({
  origin: { lat: -33.45, lon: -70.65 },
  destination: { lat: -33.42, lon: -70.6 },
  mode,
});

const snap = (nodeId: number, distance = 10): Snap[] => [
  { nodo_id: BigInt(nodeId), distancia_metros: distance },
];

const edgeRow = (id: number, lengthM: number, enriched = false) => ({
  edge_id: id,
  lengthM,
  pendientePct: 2,
  geom_json: JSON.stringify({
    type: 'LineString',
    coordinates: [
      [0, 0],
      [1, 1],
    ],
  }),
  enriched,
});

describe('RoutingService', () => {
  let service: RoutingService;
  const queryRawUnsafe = jest.fn();

  beforeEach(async () => {
    queryRawUnsafe.mockReset();
    const moduleRef = await Test.createTestingModule({
      providers: [
        RoutingService,
        {
          provide: PrismaService,
          useValue: { $queryRawUnsafe: queryRawUnsafe },
        },
      ],
    }).compile();
    service = moduleRef.get(RoutingService);
  });

  const mockSnaps = (origin: Snap[], destination: Snap[]) =>
    queryRawUnsafe
      .mockResolvedValueOnce(origin)
      .mockResolvedValueOnce(destination);

  it('returns a route with rounded distance and segment details', async () => {
    mockSnaps(snap(1), snap(2));
    queryRawUnsafe.mockResolvedValueOnce([
      edgeRow(10, 100.4),
      edgeRow(11, 50.4, true),
    ]);

    const result = await service.calculateRoute(request());

    expect(result.mode).toBe('short');
    expect(result.distanceMeters).toBe(151);
    expect(result.segments).toBe(2);
    expect(result.segmentDetails[0]).toMatchObject({
      edgeId: 10,
      slopePercent: 2,
      enriched: false,
      geometry: { type: 'LineString' },
    });
    expect(result.segmentDetails[1].enriched).toBe(true);
    expect(result.originSnap).toEqual({ nodeId: 1, distanceMeters: 10 });
    expect(result.destinationSnap).toEqual({ nodeId: 2, distanceMeters: 10 });
  });

  it('passes the snapped node ids to pgr_dijkstra', async () => {
    mockSnaps(snap(7), snap(9));
    queryRawUnsafe.mockResolvedValueOnce([edgeRow(1, 10)]);

    await service.calculateRoute(request());

    const [, originId, destinationId] = queryRawUnsafe.mock.calls[2];
    expect([originId, destinationId]).toEqual([7, 9]);
  });

  it('rejects when origin and destination snap to the same node', async () => {
    mockSnaps(snap(5), snap(5));
    await expect(service.calculateRoute(request())).rejects.toThrow(
      BadRequestException,
    );
    expect(queryRawUnsafe).toHaveBeenCalledTimes(2);
  });

  it('rejects an origin more than 500m from the network', async () => {
    mockSnaps(snap(1, 501), snap(2));
    await expect(service.calculateRoute(request())).rejects.toThrow(
      /Origin point is too far/,
    );
  });

  it('rejects a destination more than 500m from the network', async () => {
    mockSnaps(snap(1), snap(2, 750));
    await expect(service.calculateRoute(request())).rejects.toThrow(
      /Destination point is too far/,
    );
  });

  it('accepts a snap distance of exactly 500m', async () => {
    mockSnaps(snap(1, 500), snap(2, 500));
    queryRawUnsafe.mockResolvedValueOnce([edgeRow(1, 10)]);
    await expect(service.calculateRoute(request())).resolves.toBeDefined();
  });

  it('throws NotFound when no node is found near the coordinates', async () => {
    queryRawUnsafe.mockResolvedValueOnce([]);
    await expect(service.calculateRoute(request())).rejects.toThrow(
      NotFoundException,
    );
  });

  it('throws NotFound when pgr_dijkstra returns no path', async () => {
    mockSnaps(snap(1), snap(2));
    queryRawUnsafe.mockResolvedValueOnce([]);
    await expect(service.calculateRoute(request())).rejects.toThrow(
      /No route could be found/,
    );
  });

  describe('SQL by mode', () => {
    const sqlFor = async (mode: RouteMode): Promise<string> => {
      mockSnaps(snap(1), snap(2));
      queryRawUnsafe.mockResolvedValueOnce([edgeRow(1, 10)]);
      await service.calculateRoute(request(mode));
      return queryRawUnsafe.mock.calls[2][0] as string;
    };

    it.each(Object.values(RouteMode))(
      'mode %s is directed and respects oneway',
      async (mode) => {
        const sql = await sqlFor(mode);
        expect(sql).toContain('directed := true');
        expect(sql).toContain('e.oneway AND e.oneway_invertido THEN -1');
        expect(sql).toContain('e.oneway AND NOT e.oneway_invertido THEN -1');
      },
    );

    it('short uses plain length', async () => {
      const sql = await sqlFor(RouteMode.SHORT);
      expect(sql).not.toContain('scoreTipo');
      expect(sql).not.toContain('GREATEST');
    });

    it('safe falls back from enrichment score to scoreTipo', async () => {
      const sql = await sqlFor(RouteMode.SAFE);
      expect(sql).toContain('COALESCE(tc.score, e."scoreTipo")');
    });

    it('flat penalizes only uphill and flips slope sign in reverse', async () => {
      const sql = await sqlFor(RouteMode.FLAT);
      expect(sql).toContain('GREATEST(COALESCE(e."pendientePct", 0), 0) / 5');
      expect(sql).toContain('GREATEST(COALESCE(-e."pendientePct", 0), 0) / 5');
    });

    it('balanced combines enrichment with slope and falls back to scoreFinal', async () => {
      const sql = await sqlFor(RouteMode.BALANCED);
      expect(sql).toContain('COALESCE(tc.score * (1 + GREATEST');
      expect(sql).toContain('e."scoreFinal"');
    });

    it('doubles single quotes in the enrichment join (string-literal safe)', async () => {
      const sql = await sqlFor(RouteMode.SAFE);
      expect(sql).toContain("''protected''");
      expect(sql).not.toMatch(/[^']'protected'[^']/);
    });
  });
});
