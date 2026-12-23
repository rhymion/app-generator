#!/usr/bin/env python3
"""Helpers of scripts/aws-*.sh that would be fragile in shell: JSON, and the variable lists of the templates.

  aws_config.py secret NAME...                       print {"NAME": value, ...} from the environment
  aws_config.py render TEMPLATE NAME...              print TEMPLATE with its `# @secrets` lines expanded
  aws_config.py overrides CONTAINER ENV WORD...      print the `aws ecs run-task --overrides` JSON

A template line `# @secrets AppSecretArn [except NAME...]` becomes one entry per NAME that reads that key of the JSON secret
exported by the foundation stack. CloudFormation cannot build such a list from a parameter. Only names are rendered, never
values.
"""
import json
import os
import re
import sys

_MARKER = re.compile(r'^(\s*)# @secrets (\w+)(?: except (.+))?$')
_NAME = re.compile(r'^[A-Z][A-Z0-9_]*$')


def _checked(names: list[str]) -> list[str]:
    for name in names:
        if not _NAME.match(name):
            raise SystemExit(f'ERROR: not a variable name: {name}')
    return sorted(set(names))


def secret(names: list[str]) -> str:
    return json.dumps({name: os.environ[name] for name in _checked(names)})


def render(template: str, names: list[str]) -> str:
    names, lines = _checked(names), []
    for line in template.splitlines():
        marker = _MARKER.match(line)
        if not marker:
            lines.append(line)
            continue
        pad, export, excluded = marker[1], marker[2], (marker[3] or '').split()
        for name in names:
            if name not in excluded:
                lines += [f'{pad}- Name: {name}', f'{pad}  ValueFrom:', f'{pad}    Fn::Sub:',
                          f"{pad}      - '${{Arn}}:{name}::'", f'{pad}      - Arn:',
                          f"{pad}          Fn::ImportValue: !Sub '${{FoundationStack}}-{export}'"]
    return '\n'.join(lines) + '\n'


def overrides(container: str, env: str, words: list[str]) -> str:
    override: dict = {'name': container, 'command': words}
    if env:
        pairs = [pair.partition('=') for pair in env.split(',')]
        if any(not sep or not _NAME.match(name) for name, sep, _ in pairs):
            raise SystemExit('ERROR: SEED_ENV must be KEY=VALUE[,KEY=VALUE...]')
        override['environment'] = [{'name': name, 'value': value} for name, _, value in pairs]
    return json.dumps({'containerOverrides': [override]})


if __name__ == '__main__':
    command, *args = sys.argv[1:] or ['']
    if command == 'secret':
        sys.stdout.write(secret(args))
    elif command == 'render':
        with open(args[0], encoding='utf-8') as handle:
            sys.stdout.write(render(handle.read(), args[1:]))
    elif command == 'overrides':
        sys.stdout.write(overrides(args[0], args[1], args[2:]))
    else:
        raise SystemExit(__doc__)
