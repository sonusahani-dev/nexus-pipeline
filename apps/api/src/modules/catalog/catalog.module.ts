import { Module } from '@nestjs/common';
import { ApiKeyService } from './api-key.service.js';
import { ApiKeysAdminService } from './api-keys-admin.service.js';
import { ApiKeysController, ProjectsController } from './catalog.controller.js';
import { ApiKeysOrgDeletion } from './org-deletion.js';
import { ProjectsService } from './projects.service.js';

@Module({ controllers: [ProjectsController, ApiKeysController], providers: [ApiKeyService, ProjectsService, ApiKeysAdminService, ApiKeysOrgDeletion], exports: [ApiKeyService] })
export class CatalogModule {}
