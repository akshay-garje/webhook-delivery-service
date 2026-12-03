import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  UseGuards,
} from '@nestjs/common';
import { ApiKeyGuard } from '../auth/api-key.guard.js';
import { CreateEndpointDto, UpdateEndpointDto } from './endpoints.dto.js';
import { EndpointsService } from './endpoints.service.js';

@Controller('endpoints')
@UseGuards(ApiKeyGuard)
export class EndpointsController {
  constructor(private readonly endpoints: EndpointsService) {}

  @Post()
  create(@Body() dto: CreateEndpointDto) {
    return this.endpoints.create(dto);
  }

  @Get()
  list() {
    return this.endpoints.list();
  }

  @Patch(':id')
  update(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdateEndpointDto,
  ) {
    return this.endpoints.setEnabled(id, dto.enabled);
  }

  @Delete(':id')
  @HttpCode(204)
  remove(@Param('id', ParseUUIDPipe) id: string) {
    return this.endpoints.remove(id);
  }
}
