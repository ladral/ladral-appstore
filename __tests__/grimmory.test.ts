import {describe, expect, test} from "bun:test";
import {dynamicComposeSchemaYaml} from '@runtipi/common/schemas'
import {type} from "arktype";
import fs from 'node:fs'
import path from 'node:path'
import YAML from 'yaml'
import {assertSafe, readGrimmoryVersion} from '../scripts/grimmory-waf/generate'

const read = (file: string) => fs.readFileSync(path.join(process.cwd(), 'apps/grimmory', file), 'utf-8')

const composeSource = read('docker-compose.yml')
const compose = YAML.parse(composeSource)
const conf = read('coraza/grimmory-coraza.conf')

describe("grimmory", () => {
    test("docker-compose.yml matches the Runtipi schema", () => {
        // `overrides` is optional in Runtipi, but still required in the published @runtipi/common
        const parsed = dynamicComposeSchemaYaml({...compose, 'x-runtipi': {overrides: [], ...compose['x-runtipi']}})
        if (parsed instanceof type.errors) console.error(parsed.summary)
        expect(parsed instanceof type.errors).toBe(false)
    })

    test("config.json and docker-compose.yml use the same version", () => {
        expect(`v${JSON.parse(read('config.json')).version}`).toBe(readGrimmoryVersion(composeSource))
    })

    test("only the WAF is reachable from outside", () => {
        for (const [name, service] of Object.entries<any>(compose.services)) {
            expect(service.ports).toBeUndefined()
            expect(service.network_mode).toBeUndefined()
            expect(service['x-runtipi']?.is_main ?? false).toBe(name === 'caddy')
            expect(service['x-runtipi']?.internal_port !== undefined).toBe(name === 'caddy')
        }
    })

    test("all images are pinned by digest", () => {
        for (const service of Object.values<any>(compose.services)) {
            expect(service.image).toMatch(/:[^@]+@sha256:[0-9a-f]{64}$/)
        }
    })

    test("the generated rules contain only expected directives", () => {
        conf.trimEnd().split('\n').forEach(assertSafe)
        expect(conf).toContain("msg:'Unknown API endpoint'")
    })

    test("the generator refuses dangerous directives", () => {
        for (const line of [
            'SecRuleEngine Off',
            'Include /etc/passwd',
            'SecAction "id:1,phase:1,pass,ctl:ruleEngine=Off"',
            'SecRule ARGS "@rx a" "id:1,phase:2,pass,exec:/bin/sh"',
            'SecRule ARGS "@rx a" "id:1,phase:2,pass"\nSecRuleEngine Off',
        ]) {
            expect(() => assertSafe(line)).toThrow()
        }
    })
})
