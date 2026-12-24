import { Module } from '@nestjs/common';
import { CatalogModule } from '../catalog/index.js';
import { TelemetryModule } from '../telemetry/index.js';
import { ADMISSION_CONFIG, loadAdmissionConfig } from './admission.config.js';
import { AdmissionService } from './admission.service.js';
import { CredentialGate } from './credential-gate.service.js';
import { DeploymentsAdapterController } from './deployments-adapter.controller.js';
import { OtlpController } from './otlp/otlp.controller.js';
import { OtlpDecoder, OtlpService } from './otlp/otlp.service.js';
import { IngestHealthController } from './ingest-health.controller.js';
import { IngestController } from './ingest.controller.js';
import { IngestService } from './ingest.service.js';
import { QuotaLimits } from './quota-limits.js';
import { UsageMeter } from './usage-meter.js';

@Module({
  imports: [CatalogModule, TelemetryModule],
  controllers: [IngestController, DeploymentsAdapterController, IngestHealthController, OtlpController],
  providers: [{ provide: ADMISSION_CONFIG, useFactory: () => loadAdmissionConfig() }, QuotaLimits, UsageMeter, AdmissionService, IngestService, CredentialGate, OtlpDecoder, OtlpService],
})
export class IngestModule {}
