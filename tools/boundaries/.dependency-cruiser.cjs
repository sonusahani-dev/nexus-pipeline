module.exports = {
  "forbidden": [
    {
      "name": "boundary-platform-must-not-import-identity-or-tenancy-or-catalog-or-ingest-or-telemetry-or-errors-or-logs-or-metrics-or-deployments-or-rules-or-incidents-or-notifications-or-ai-or-integrations",
      "severity": "error",
      "comment": "ADR-001 matrix: platform may only import platform",
      "from": {
        "path": "(^|/)modules/platform/"
      },
      "to": {
        "path": "(^|/)modules/(identity|tenancy|catalog|ingest|telemetry|errors|logs|metrics|deployments|rules|incidents|notifications|ai|integrations)/"
      }
    },
    {
      "name": "boundary-identity-must-not-import-tenancy-or-catalog-or-ingest-or-telemetry-or-errors-or-logs-or-metrics-or-deployments-or-rules-or-incidents-or-notifications-or-ai-or-integrations",
      "severity": "error",
      "comment": "ADR-001 matrix: identity may only import identity, platform",
      "from": {
        "path": "(^|/)modules/identity/"
      },
      "to": {
        "path": "(^|/)modules/(tenancy|catalog|ingest|telemetry|errors|logs|metrics|deployments|rules|incidents|notifications|ai|integrations)/"
      }
    },
    {
      "name": "boundary-tenancy-must-not-import-catalog-or-ingest-or-telemetry-or-errors-or-logs-or-metrics-or-deployments-or-rules-or-incidents-or-notifications-or-ai-or-integrations",
      "severity": "error",
      "comment": "ADR-001 matrix: tenancy may only import tenancy, platform, identity",
      "from": {
        "path": "(^|/)modules/tenancy/"
      },
      "to": {
        "path": "(^|/)modules/(catalog|ingest|telemetry|errors|logs|metrics|deployments|rules|incidents|notifications|ai|integrations)/"
      }
    },
    {
      "name": "boundary-catalog-must-not-import-identity-or-ingest-or-telemetry-or-errors-or-logs-or-metrics-or-deployments-or-rules-or-incidents-or-notifications-or-ai-or-integrations",
      "severity": "error",
      "comment": "ADR-001 matrix: catalog may only import catalog, platform, tenancy",
      "from": {
        "path": "(^|/)modules/catalog/"
      },
      "to": {
        "path": "(^|/)modules/(identity|ingest|telemetry|errors|logs|metrics|deployments|rules|incidents|notifications|ai|integrations)/"
      }
    },
    {
      "name": "boundary-ingest-must-not-import-identity-or-tenancy-or-errors-or-logs-or-metrics-or-deployments-or-rules-or-incidents-or-notifications-or-ai-or-integrations",
      "severity": "error",
      "comment": "ADR-001 matrix: ingest may only import ingest, platform, catalog, telemetry",
      "from": {
        "path": "(^|/)modules/ingest/"
      },
      "to": {
        "path": "(^|/)modules/(identity|tenancy|errors|logs|metrics|deployments|rules|incidents|notifications|ai|integrations)/"
      }
    },
    {
      "name": "boundary-telemetry-must-not-import-identity-or-tenancy-or-ingest-or-rules-or-incidents-or-notifications-or-ai-or-integrations",
      "severity": "error",
      "comment": "ADR-001 matrix: telemetry may only import telemetry, platform, catalog, errors, logs, metrics, deployments",
      "from": {
        "path": "(^|/)modules/telemetry/"
      },
      "to": {
        "path": "(^|/)modules/(identity|tenancy|ingest|rules|incidents|notifications|ai|integrations)/"
      }
    },
    {
      "name": "boundary-errors-must-not-import-identity-or-tenancy-or-ingest-or-telemetry-or-logs-or-metrics-or-deployments-or-rules-or-incidents-or-notifications-or-ai-or-integrations",
      "severity": "error",
      "comment": "ADR-001 matrix: errors may only import errors, platform, catalog",
      "from": {
        "path": "(^|/)modules/errors/"
      },
      "to": {
        "path": "(^|/)modules/(identity|tenancy|ingest|telemetry|logs|metrics|deployments|rules|incidents|notifications|ai|integrations)/"
      }
    },
    {
      "name": "boundary-logs-must-not-import-identity-or-tenancy-or-ingest-or-telemetry-or-errors-or-metrics-or-deployments-or-rules-or-incidents-or-notifications-or-ai-or-integrations",
      "severity": "error",
      "comment": "ADR-001 matrix: logs may only import logs, platform, catalog",
      "from": {
        "path": "(^|/)modules/logs/"
      },
      "to": {
        "path": "(^|/)modules/(identity|tenancy|ingest|telemetry|errors|metrics|deployments|rules|incidents|notifications|ai|integrations)/"
      }
    },
    {
      "name": "boundary-metrics-must-not-import-identity-or-tenancy-or-ingest-or-telemetry-or-errors-or-logs-or-deployments-or-rules-or-incidents-or-notifications-or-ai-or-integrations",
      "severity": "error",
      "comment": "ADR-001 matrix: metrics may only import metrics, platform, catalog",
      "from": {
        "path": "(^|/)modules/metrics/"
      },
      "to": {
        "path": "(^|/)modules/(identity|tenancy|ingest|telemetry|errors|logs|deployments|rules|incidents|notifications|ai|integrations)/"
      }
    },
    {
      "name": "boundary-deployments-must-not-import-identity-or-tenancy-or-ingest-or-telemetry-or-logs-or-metrics-or-rules-or-incidents-or-notifications-or-ai-or-integrations",
      "severity": "error",
      "comment": "ADR-001 matrix: deployments may only import deployments, platform, catalog, errors",
      "from": {
        "path": "(^|/)modules/deployments/"
      },
      "to": {
        "path": "(^|/)modules/(identity|tenancy|ingest|telemetry|logs|metrics|rules|incidents|notifications|ai|integrations)/"
      }
    },
    {
      "name": "boundary-rules-must-not-import-identity-or-tenancy-or-ingest-or-logs-or-deployments-or-incidents-or-notifications-or-ai-or-integrations",
      "severity": "error",
      "comment": "ADR-001 matrix: rules may only import rules, platform, catalog, telemetry, errors, metrics",
      "from": {
        "path": "(^|/)modules/rules/"
      },
      "to": {
        "path": "(^|/)modules/(identity|tenancy|ingest|logs|deployments|incidents|notifications|ai|integrations)/"
      }
    },
    {
      "name": "boundary-incidents-must-not-import-identity-or-ingest-or-telemetry-or-logs-or-metrics-or-notifications-or-ai-or-integrations",
      "severity": "error",
      "comment": "ADR-001 matrix: incidents may only import incidents, platform, tenancy, catalog, errors, rules, deployments",
      "from": {
        "path": "(^|/)modules/incidents/"
      },
      "to": {
        "path": "(^|/)modules/(identity|ingest|telemetry|logs|metrics|notifications|ai|integrations)/"
      }
    },
    {
      "name": "boundary-notifications-must-not-import-identity-or-ingest-or-telemetry-or-errors-or-logs-or-metrics-or-deployments-or-rules-or-ai-or-integrations",
      "severity": "error",
      "comment": "ADR-001 matrix: notifications may only import notifications, platform, tenancy, catalog, incidents",
      "from": {
        "path": "(^|/)modules/notifications/"
      },
      "to": {
        "path": "(^|/)modules/(identity|ingest|telemetry|errors|logs|metrics|deployments|rules|ai|integrations)/"
      }
    },
    {
      "name": "boundary-ai-must-not-import-identity-or-tenancy-or-ingest-or-logs-or-metrics-or-deployments-or-rules-or-notifications-or-integrations",
      "severity": "error",
      "comment": "ADR-001 matrix: ai may only import ai, platform, catalog, telemetry, errors, incidents",
      "from": {
        "path": "(^|/)modules/ai/"
      },
      "to": {
        "path": "(^|/)modules/(identity|tenancy|ingest|logs|metrics|deployments|rules|notifications|integrations)/"
      }
    },
    {
      "name": "boundary-integrations-must-not-import-identity-or-tenancy-or-catalog-or-ingest-or-telemetry-or-errors-or-logs-or-metrics-or-deployments-or-rules-or-incidents-or-notifications-or-ai",
      "severity": "error",
      "comment": "ADR-001 matrix: integrations may only import integrations, platform",
      "from": {
        "path": "(^|/)modules/integrations/"
      },
      "to": {
        "path": "(^|/)modules/(identity|tenancy|catalog|ingest|telemetry|errors|logs|metrics|deployments|rules|incidents|notifications|ai)/"
      }
    },
    {
      "name": "no-deep-imports-into-other-modules",
      "severity": "error",
      "comment": "ADR-001: modules expose a public index; deep imports into another module are forbidden",
      "from": {
        "path": "(^|/)modules/([^/]+)/"
      },
      "to": {
        "path": "(^|/)modules/[^/]+/(?!index\\.)",
        "pathNot": [
          "(^|/)modules/$2/"
        ]
      }
    },
    {
      "name": "no-circular",
      "severity": "error",
      "from": {},
      "to": {
        "circular": true
      }
    }
  ],
  "options": {
    "doNotFollow": {
      "path": "node_modules"
    },
    "tsPreCompilationDeps": false
  }
};
