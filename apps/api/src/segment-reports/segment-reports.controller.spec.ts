import { INestApplication, NotFoundException } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import * as request from 'supertest';
import { SegmentReportsController } from './segment-reports.controller';
import { SegmentReportsService } from './segment-reports.service';

describe('SegmentReportsController (HTTP)', () => {
  let app: INestApplication;
  const service = {
    create: jest.fn(),
    findAll: jest.fn(),
    findByEdge: jest.fn(),
    update: jest.fn(),
    remove: jest.fn(),
  };

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      controllers: [SegmentReportsController],
      providers: [{ provide: SegmentReportsService, useValue: service }],
    }).compile();
    app = moduleRef.createNestApplication();
    await app.init();
  });

  afterAll(async () => {
    await app.close();
  });

  beforeEach(() => {
    Object.values(service).forEach((fn) => fn.mockReset());
  });

  const body = { edgeId: 14360, type: 'protected', condition: 'good' };

  describe('POST /segment-reports', () => {
    it('responds 200 (not 201) with the created report', async () => {
      service.create.mockResolvedValue({ id: 1, ...body });
      const res = await request(app.getHttpServer())
        .post('/segment-reports')
        .send(body)
        .expect(200);
      expect(res.body).toEqual({ id: 1, ...body });
      expect(service.create).toHaveBeenCalledWith(body);
    });

    it('responds 400 for an invalid body without calling the service', async () => {
      await request(app.getHttpServer())
        .post('/segment-reports')
        .send({ ...body, type: 'dirt' })
        .expect(400);
      expect(service.create).not.toHaveBeenCalled();
    });
  });

  describe('GET', () => {
    it('lists all reports', async () => {
      service.findAll.mockResolvedValue([{ id: 1 }]);
      const res = await request(app.getHttpServer())
        .get('/segment-reports')
        .expect(200);
      expect(res.body).toEqual([{ id: 1 }]);
    });

    it('filters by edge id, parsed as a number', async () => {
      service.findByEdge.mockResolvedValue([]);
      await request(app.getHttpServer())
        .get('/segment-reports/14360')
        .expect(200);
      expect(service.findByEdge).toHaveBeenCalledWith(14360);
    });

    it('responds 400 when the edge id is not numeric', async () => {
      await request(app.getHttpServer())
        .get('/segment-reports/abc')
        .expect(400);
      expect(service.findByEdge).not.toHaveBeenCalled();
    });
  });

  describe('PUT /segment-reports/:id', () => {
    it('updates a report', async () => {
      service.update.mockResolvedValue({ id: 2, condition: 'poor' });
      await request(app.getHttpServer())
        .put('/segment-reports/2')
        .send({ condition: 'poor' })
        .expect(200);
      expect(service.update).toHaveBeenCalledWith(2, { condition: 'poor' });
    });

    it('responds 404 when the service reports a missing report', async () => {
      service.update.mockRejectedValue(new NotFoundException('nope'));
      await request(app.getHttpServer())
        .put('/segment-reports/99')
        .send({ notes: 'x' })
        .expect(404);
    });

    it('responds 400 for an invalid body', async () => {
      await request(app.getHttpServer())
        .put('/segment-reports/2')
        .send({ condition: 'meh' })
        .expect(400);
      expect(service.update).not.toHaveBeenCalled();
    });
  });

  describe('DELETE /segment-reports/:id', () => {
    it('responds 204 with an empty body', async () => {
      service.remove.mockResolvedValue({ id: 2 });
      const res = await request(app.getHttpServer())
        .delete('/segment-reports/2')
        .expect(204);
      expect(res.body).toEqual({});
      expect(service.remove).toHaveBeenCalledWith(2);
    });

    it('responds 404 when the report does not exist', async () => {
      service.remove.mockRejectedValue(new NotFoundException('nope'));
      await request(app.getHttpServer())
        .delete('/segment-reports/99')
        .expect(404);
    });
  });
});
