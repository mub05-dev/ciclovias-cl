import { Injectable, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import {
  CreateSegmentReportDto,
  UpdateSegmentReportDto,
} from './dto/segment-report.dto';

@Injectable()
export class SegmentReportsService {
  constructor(private readonly prisma: PrismaService) {}

  async create(dto: CreateSegmentReportDto) {
    try {
      return await this.prisma.tramoCalidad.create({ data: dto });
    } catch (error) {
      // P2003: foreign key violation. The only FK on this table is edgeId.
      if (
        error instanceof Prisma.PrismaClientKnownRequestError &&
        error.code === 'P2003'
      ) {
        throw new NotFoundException(`Edge ${dto.edgeId} not found.`);
      }
      throw error;
    }
  }

  async findAll() {
    return this.prisma.tramoCalidad.findMany({
      orderBy: { createdAt: 'desc' },
    });
  }

  async findByEdge(edgeId: number) {
    return this.prisma.tramoCalidad.findMany({
      where: { edgeId },
      orderBy: { createdAt: 'desc' },
    });
  }

  async update(id: number, dto: UpdateSegmentReportDto) {
    await this.findOneOrThrow(id);
    return this.prisma.tramoCalidad.update({ where: { id }, data: dto });
  }

  async remove(id: number) {
    await this.findOneOrThrow(id);
    return this.prisma.tramoCalidad.delete({ where: { id } });
  }

  private async findOneOrThrow(id: number) {
    const report = await this.prisma.tramoCalidad.findUnique({ where: { id } });
    if (!report) throw new NotFoundException(`Segment report ${id} not found.`);
    return report;
  }
}
