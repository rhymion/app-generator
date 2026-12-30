#!/usr/bin/env python3
"""Helpers of scripts/azure-*.sh that would be fragile in shell: JSON.

  azure_config.py parameters FOUNDATION_FILE NAME=VALUE... NAME:=JSON... [--secrets NAME...]
      print an ARM parameter file. FOUNDATION_FILE holds the outputs of foundation.bicep (`-` for none). Each name after
      --secrets goes into `secretNames`, and its value, from the environment, into the secure object `secretValues`.
  azure_config.py execution [ENV [WORD...]] < containers.json
      print the body that starts one job execution, with KEY=VALUE[,KEY=VALUE...] added and the command replaced.
"""
import json
import os
import re
import sys

_NAME = re.compile(r'^[A-Z][A-Z0-9_]*$')


def parameters(foundation: dict | None, settings: list[str], secrets: list[str] | None) -> dict:
    values: dict = {}
    if foundation is not None:
        values['foundation'] = {name: output['value'] for name, output in foundation.items()}
    for setting in settings:
        name, sep, value = setting.partition('=')
        if not sep:
            raise SystemExit(f'ERROR: not NAME=VALUE: {name}')
        values[name.removesuffix(':')] = json.loads(value) if name.endswith(':') else value
    if secrets is not None:
        for name in secrets:
            if not _NAME.match(name):
                raise SystemExit(f'ERROR: not a variable name: {name}')
        values['secretNames'] = sorted(set(secrets))
        values['secretValues'] = {name: os.environ[name] for name in values['secretNames']}
    return {
        '$schema': 'https://schema.management.azure.com/schemas/2019-04-01/deploymentParameters.json#',
        'contentVersion': '1.0.0.0',
        'parameters': {name: {'value': value} for name, value in values.items()},
    }


def execution(containers: list[dict], env: str = '', words: list[str] | None = None) -> dict:
    # Only what the start request accepts; `show` also returns probes and the like.
    container = {key: containers[0][key] for key in ('name', 'image', 'command', 'args', 'env', 'resources')
                 if containers[0].get(key) is not None}
    container['resources'] = {key: container['resources'][key] for key in ('cpu', 'memory')}
    if words:
        container['command'] = words
    if env:
        pairs = [pair.partition('=') for pair in env.split(',')]
        if any(not sep or not _NAME.match(name) for name, sep, _ in pairs):
            raise SystemExit('ERROR: SEED_ENV must be KEY=VALUE[,KEY=VALUE...]')
        added = {name: value for name, _, value in pairs}
        container['env'] = [entry for entry in container.get('env', []) if entry['name'] not in added]
        container['env'] += [{'name': name, 'value': value} for name, value in added.items()]
    return {'containers': [container]}


def main(argv: list[str]) -> dict:
    command, *args = argv or ['']
    if command == 'parameters' and args:
        secrets = None
        if '--secrets' in args:
            at = args.index('--secrets')
            args, secrets = args[:at], args[at + 1:]
        foundation = None
        if args[0] != '-':
            with open(args[0], encoding='utf-8') as handle:
                foundation = json.load(handle)
        return parameters(foundation, args[1:], secrets)
    if command == 'execution':
        return execution(json.load(sys.stdin), args[0] if args else '', args[1:])
    raise SystemExit(__doc__)


if __name__ == '__main__':
    print(json.dumps(main(sys.argv[1:])))
