import { BadRequestException, ValidationPipe } from '@nestjs/common';
import {
  CreateSegmentReportDto,
  UpdateSegmentReportDto,
} from './segment-report.dto';

const pipe = new ValidationPipe();
const create = (body: unknown) =>
  pipe.transform(body, { type: 'body', metatype: CreateSegmentReportDto });
const update = (body: unknown) =>
  pipe.transform(body, { type: 'body', metatype: UpdateSegmentReportDto });

const valid = { edgeId: 14360, type: 'protected', condition: 'good' };

describe('CreateSegmentReportDto', () => {
  it('accepts the minimal valid body', async () => {
    await expect(create(valid)).resolves.toBeDefined();
  });

  it('accepts optional lit and notes', async () => {
    await expect(
      create({ ...valid, lit: true, notes: 'Ciclovía bidireccional' }),
    ).resolves.toBeDefined();
  });

  it.each(['protected', 'painted', 'shared', 'unprotected'])(
    'accepts type %s',
    async (type) => {
      await expect(create({ ...valid, type })).resolves.toBeDefined();
    },
  );

  it.each(['good', 'fair', 'poor'])('accepts condition %s', async (c) => {
    await expect(create({ ...valid, condition: c })).resolves.toBeDefined();
  });

  it.each([
    ['unknown type', { type: 'dirt' }],
    ['unknown condition', { condition: 'terrible' }],
    ['missing type', { type: undefined }],
    ['missing condition', { condition: undefined }],
    ['missing edgeId', { edgeId: undefined }],
    ['non-integer edgeId', { edgeId: 1.5 }],
    ['string edgeId', { edgeId: '14360' }],
    ['non-boolean lit', { lit: 'yes' }],
    ['non-string notes', { notes: 42 }],
    ['notes over 500 chars', { notes: 'x'.repeat(501) }],
  ])('rejects %s', async (_label, override) => {
    await expect(create({ ...valid, ...override })).rejects.toBeInstanceOf(
      BadRequestException,
    );
  });

  it('accepts notes of exactly 500 chars', async () => {
    await expect(
      create({ ...valid, notes: 'x'.repeat(500) }),
    ).resolves.toBeDefined();
  });
});

describe('UpdateSegmentReportDto', () => {
  it('accepts an empty body (all fields optional)', async () => {
    await expect(update({})).resolves.toBeDefined();
  });

  it('accepts a partial update', async () => {
    await expect(update({ condition: 'poor' })).resolves.toBeDefined();
  });

  it('does not allow changing the edge', async () => {
    // edgeId is not part of the update DTO; with whitelisting it is stripped.
    const strict = new ValidationPipe({ whitelist: true });
    const result = (await strict.transform(
      { edgeId: 1, notes: 'n' },
      { type: 'body', metatype: UpdateSegmentReportDto },
    )) as Record<string, unknown>;
    expect(result).not.toHaveProperty('edgeId');
  });

  it.each([
    ['unknown type', { type: 'dirt' }],
    ['unknown condition', { condition: 'meh' }],
    ['non-boolean lit', { lit: 1 }],
    ['notes over 500 chars', { notes: 'x'.repeat(501) }],
  ])('rejects %s', async (_label, body) => {
    await expect(update(body)).rejects.toBeInstanceOf(BadRequestException);
  });
});
