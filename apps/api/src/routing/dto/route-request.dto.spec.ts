import { ValidationPipe, BadRequestException } from '@nestjs/common';
import { RouteRequestDto, RouteMode } from './route-request.dto';

const pipe = new ValidationPipe({ transform: true });
const meta = { type: 'body' as const, metatype: RouteRequestDto };

const valid = {
  origin: { lat: -33.45, lon: -70.65 },
  destination: { lat: -33.42, lon: -70.6 },
  mode: 'short',
};

describe('RouteRequestDto validation', () => {
  it('accepts a valid request and transforms it into the DTO class', async () => {
    const result = (await pipe.transform(valid, meta)) as RouteRequestDto;
    expect(result).toBeInstanceOf(RouteRequestDto);
    expect(result.mode).toBe(RouteMode.SHORT);
    expect(result.origin.lat).toBe(-33.45);
  });

  it.each(['short', 'safe', 'flat', 'balanced'])(
    'accepts mode %s',
    async (mode) => {
      await expect(
        pipe.transform({ ...valid, mode }, meta),
      ).resolves.toBeDefined();
    },
  );

  it('rejects an unknown mode', async () => {
    await expect(
      pipe.transform({ ...valid, mode: 'fastest' }, meta),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it.each([
    ['lat above 90', { lat: 91, lon: 0 }],
    ['lat below -90', { lat: -91, lon: 0 }],
    ['lon above 180', { lat: 0, lon: 181 }],
    ['lon below -180', { lat: 0, lon: -181 }],
  ])('rejects origin with %s', async (_label, origin) => {
    await expect(
      pipe.transform({ ...valid, origin }, meta),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it('accepts coordinates exactly on the limits', async () => {
    await expect(
      pipe.transform(
        {
          ...valid,
          origin: { lat: 90, lon: -180 },
          destination: { lat: -90, lon: 180 },
        },
        meta,
      ),
    ).resolves.toBeDefined();
  });

  it('rejects string coordinates', async () => {
    await expect(
      pipe.transform(
        { ...valid, origin: { lat: '-33.45', lon: '-70.65' } },
        meta,
      ),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it('rejects missing origin', async () => {
    const rest = { destination: valid.destination, mode: valid.mode };
    await expect(pipe.transform(rest, meta)).rejects.toBeInstanceOf(
      BadRequestException,
    );
  });

  it('rejects missing destination', async () => {
    const rest = { origin: valid.origin, mode: valid.mode };
    await expect(pipe.transform(rest, meta)).rejects.toBeInstanceOf(
      BadRequestException,
    );
  });
});
