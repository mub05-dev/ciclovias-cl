import { Test } from '@nestjs/testing';
import { NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { SegmentReportsService } from './segment-reports.service';
import { PrismaService } from '../prisma/prisma.service';

describe('SegmentReportsService', () => {
  let service: SegmentReportsService;
  const tramoCalidad = {
    create: jest.fn(),
    findMany: jest.fn(),
    findUnique: jest.fn(),
    update: jest.fn(),
    delete: jest.fn(),
  };

  beforeEach(async () => {
    Object.values(tramoCalidad).forEach((fn) => fn.mockReset());
    const moduleRef = await Test.createTestingModule({
      providers: [
        SegmentReportsService,
        { provide: PrismaService, useValue: { tramoCalidad } },
      ],
    }).compile();
    service = moduleRef.get(SegmentReportsService);
  });

  it('create passes the DTO to Prisma and returns the created row', async () => {
    const dto = { edgeId: 1, type: 'painted', condition: 'fair' } as const;
    tramoCalidad.create.mockResolvedValue({ id: 9, ...dto });

    await expect(service.create(dto)).resolves.toEqual({ id: 9, ...dto });
    expect(tramoCalidad.create).toHaveBeenCalledWith({ data: dto });
  });

  it('create throws NotFound when the edge does not exist (FK violation)', async () => {
    tramoCalidad.create.mockRejectedValue(
      new Prisma.PrismaClientKnownRequestError('FK failed', {
        code: 'P2003',
        clientVersion: 'test',
      }),
    );
    await expect(
      service.create({ edgeId: 42, type: 'painted', condition: 'fair' }),
    ).rejects.toThrow(new NotFoundException('Edge 42 not found.'));
  });

  it('create rethrows any other database error untouched', async () => {
    const error = new Prisma.PrismaClientKnownRequestError('boom', {
      code: 'P2002',
      clientVersion: 'test',
    });
    tramoCalidad.create.mockRejectedValue(error);
    await expect(
      service.create({ edgeId: 1, type: 'painted', condition: 'fair' }),
    ).rejects.toBe(error);
  });

  it('findAll returns newest reports first', async () => {
    tramoCalidad.findMany.mockResolvedValue([]);
    await service.findAll();
    expect(tramoCalidad.findMany).toHaveBeenCalledWith({
      orderBy: { createdAt: 'desc' },
    });
  });

  it('findByEdge filters by edge and returns newest first', async () => {
    tramoCalidad.findMany.mockResolvedValue([]);
    await service.findByEdge(14360);
    expect(tramoCalidad.findMany).toHaveBeenCalledWith({
      where: { edgeId: 14360 },
      orderBy: { createdAt: 'desc' },
    });
  });

  describe('update', () => {
    it('updates an existing report', async () => {
      tramoCalidad.findUnique.mockResolvedValue({ id: 3 });
      tramoCalidad.update.mockResolvedValue({ id: 3, condition: 'poor' });

      await expect(service.update(3, { condition: 'poor' })).resolves.toEqual({
        id: 3,
        condition: 'poor',
      });
      expect(tramoCalidad.update).toHaveBeenCalledWith({
        where: { id: 3 },
        data: { condition: 'poor' },
      });
    });

    it('throws NotFound and does not write when the report is missing', async () => {
      tramoCalidad.findUnique.mockResolvedValue(null);
      await expect(service.update(99, { notes: 'x' })).rejects.toThrow(
        NotFoundException,
      );
      expect(tramoCalidad.update).not.toHaveBeenCalled();
    });
  });

  describe('remove', () => {
    it('deletes an existing report', async () => {
      tramoCalidad.findUnique.mockResolvedValue({ id: 3 });
      tramoCalidad.delete.mockResolvedValue({ id: 3 });

      await service.remove(3);
      expect(tramoCalidad.delete).toHaveBeenCalledWith({ where: { id: 3 } });
    });

    it('throws NotFound and does not delete when the report is missing', async () => {
      tramoCalidad.findUnique.mockResolvedValue(null);
      await expect(service.remove(99)).rejects.toThrow(/Segment report 99/);
      expect(tramoCalidad.delete).not.toHaveBeenCalled();
    });
  });
});
