import { NotFoundException } from '@nestjs/common';
import { Pool } from 'pg';
import { PrismaService } from '../../src/prisma/prisma.service';
import { SegmentReportsService } from '../../src/segment-reports/segment-reports.service';
import { getIntegrationDatabaseUrl, resetSchema, seedGraph } from './test-db';

describe('SegmentReportsService against real PostgreSQL', () => {
  let pool: Pool;
  let prisma: PrismaService;
  let service: SegmentReportsService;
  let edgeA: number;
  let edgeB: number;

  beforeAll(async () => {
    const url = getIntegrationDatabaseUrl();
    process.env.DATABASE_URL = url;
    pool = new Pool({ connectionString: url });

    await resetSchema(pool);
    await seedGraph(
      pool,
      [
        { id: 1, lon: -70.65, lat: -33.45 },
        { id: 2, lon: -70.649, lat: -33.45 },
        { id: 3, lon: -70.648, lat: -33.45 },
      ],
      [
        { from: 1, to: 2, lengthM: 90, scoreTipo: 1, scoreFinal: 1 },
        { from: 2, to: 3, lengthM: 90, scoreTipo: 1, scoreFinal: 1 },
      ],
    );
    const { rows } = await pool.query<{ id: number }>(
      'SELECT id FROM edges ORDER BY id',
    );
    [edgeA, edgeB] = rows.map((r) => r.id);

    prisma = new PrismaService();
    await prisma.onModuleInit();
    service = new SegmentReportsService(prisma);
  });

  afterAll(async () => {
    await prisma?.onModuleDestroy();
    await pool?.end();
  });

  beforeEach(async () => {
    await pool.query('DELETE FROM tramos_calidad');
  });

  it('creates a report with defaults for lit, notes, reported_by and created_at', async () => {
    const created = await service.create({
      edgeId: edgeA,
      type: 'protected',
      condition: 'good',
    });

    expect(created).toMatchObject({
      edgeId: edgeA,
      type: 'protected',
      condition: 'good',
      lit: null,
      notes: null,
      reportedBy: 'marco',
    });
    expect(created.createdAt).toBeInstanceOf(Date);

    // Column names match what RoutingService's SQL reads.
    const { rows } = await pool.query(
      `SELECT "edgeId", type, condition, reported_by, created_at FROM tramos_calidad WHERE id = $1`,
      [created.id],
    );
    expect(rows).toHaveLength(1);
    expect(rows[0].type).toBe('protected');
  });

  it('stores optional lit and notes', async () => {
    const created = await service.create({
      edgeId: edgeA,
      type: 'painted',
      condition: 'fair',
      lit: true,
      notes: 'Bien iluminada',
    });
    expect(created).toMatchObject({ lit: true, notes: 'Bien iluminada' });
  });

  it('lists reports newest first and filters by edge', async () => {
    const first = await service.create({
      edgeId: edgeA,
      type: 'shared',
      condition: 'poor',
    });
    await pool.query(
      `UPDATE tramos_calidad SET created_at = now() - interval '1 day' WHERE id = $1`,
      [first.id],
    );
    const second = await service.create({
      edgeId: edgeA,
      type: 'protected',
      condition: 'good',
    });
    const other = await service.create({
      edgeId: edgeB,
      type: 'painted',
      condition: 'fair',
    });

    expect((await service.findAll()).map((r) => r.id)).toEqual(
      expect.arrayContaining([first.id, second.id, other.id]),
    );
    expect((await service.findByEdge(edgeA)).map((r) => r.id)).toEqual([
      second.id,
      first.id,
    ]);
    expect((await service.findByEdge(edgeB)).map((r) => r.id)).toEqual([
      other.id,
    ]);
    expect(await service.findByEdge(999999)).toEqual([]);
  });

  it('updates only the provided fields', async () => {
    const created = await service.create({
      edgeId: edgeA,
      type: 'painted',
      condition: 'good',
      notes: 'original',
    });
    const updated = await service.update(created.id, { condition: 'poor' });

    expect(updated).toMatchObject({
      id: created.id,
      type: 'painted',
      condition: 'poor',
      notes: 'original',
    });
  });

  it('removes a report, then reports it as not found', async () => {
    const created = await service.create({
      edgeId: edgeA,
      type: 'painted',
      condition: 'good',
    });
    await service.remove(created.id);

    const { rowCount } = await pool.query(
      'SELECT 1 FROM tramos_calidad WHERE id = $1',
      [created.id],
    );
    expect(rowCount).toBe(0);
    await expect(service.remove(created.id)).rejects.toThrow(NotFoundException);
    await expect(service.update(created.id, { notes: 'x' })).rejects.toThrow(
      NotFoundException,
    );
  });

  it('rejects a report for an edge that does not exist with NotFound', async () => {
    await expect(
      service.create({ edgeId: 999999, type: 'protected', condition: 'good' }),
    ).rejects.toThrow(new NotFoundException('Edge 999999 not found.'));
    const { rowCount } = await pool.query('SELECT 1 FROM tramos_calidad');
    expect(rowCount).toBe(0);
  });
});
