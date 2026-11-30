#!/usr/bin/env python3
"""Render alert-rules.yaml into Grafana ruler API payloads.

alert-rules.yaml uses Grafana's file-provisioning format. The ruler API
(POST /api/ruler/grafana/api/v1/rules/{folderUID}) expects a slightly
different shape, so this script converts between them. It keeps the YAML
as the only copy of the rules: apply.sh used to carry a hand-written JSON
duplicate of every rule, and the two drifted.

Usage:
  render-rules.py <alert-rules.yaml> <prometheus-datasource-uid>

Prints one compact JSON rule group per line.
"""

import json
import sys

try:
    import yaml
except ImportError:
    sys.exit("render-rules.py needs PyYAML: python3 -m pip install pyyaml")

DS_PLACEHOLDER = "__PROMETHEUS_DS_UID__"


def substitute_datasource(value, ds_uid):
    if isinstance(value, dict):
        return {k: substitute_datasource(v, ds_uid) for k, v in value.items()}
    if isinstance(value, list):
        return [substitute_datasource(v, ds_uid) for v in value]
    if value == DS_PLACEHOLDER:
        return ds_uid
    return value


def render_rule(rule):
    grafana_alert = {
        "uid": rule["uid"],
        "title": rule["title"],
        "condition": rule["condition"],
        "data": rule["data"],
        "no_data_state": rule.get("noDataState", "NoData"),
        "exec_err_state": rule.get("execErrState", "Error"),
    }
    if "missingSeriesEvalsToResolve" in rule:
        grafana_alert["missing_series_evals_to_resolve"] = rule[
            "missingSeriesEvalsToResolve"
        ]
    return {
        "grafana_alert": grafana_alert,
        "for": rule.get("for", "0s"),
        "keep_firing_for": rule.get("keepFiringFor", "0s"),
        "labels": rule.get("labels", {}),
        "annotations": rule.get("annotations", {}),
    }


def main():
    if len(sys.argv) != 3:
        sys.exit(__doc__)
    path, ds_uid = sys.argv[1], sys.argv[2]
    with open(path) as f:
        doc = yaml.safe_load(f)

    for group in doc["groups"]:
        payload = {
            "name": group["name"],
            "interval": group.get("interval", "1m"),
            "rules": [render_rule(r) for r in group["rules"]],
        }
        print(json.dumps(substitute_datasource(payload, ds_uid)))


if __name__ == "__main__":
    main()
