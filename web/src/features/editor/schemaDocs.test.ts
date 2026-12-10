import { describe, expect, it } from 'vitest'
import { explain, explainPath, summary, yamlPathAt } from './schemaDocs'

// Shaped like the Backend's conversion of the real OpenAPI v3 document (schema.go).
const SCHEMA = {
  $ref: '#/definitions/io.k8s.api.apps.v1.Deployment',
  definitions: {
    'io.k8s.api.apps.v1.Deployment': {
      description: 'Deployment enables declarative updates for Pods and ReplicaSets.',
      type: 'object',
      properties: {
        apiVersion: { type: 'string', description: 'APIVersion defines the versioned schema of this representation of an object.' },
        kind: { type: 'string' },
        metadata: { allOf: [{ $ref: '#/definitions/io.k8s.apimachinery.pkg.apis.meta.v1.ObjectMeta' }], default: {}, description: 'Standard object metadata.' },
        spec: { allOf: [{ $ref: '#/definitions/io.k8s.api.apps.v1.DeploymentSpec' }], default: {}, description: 'Specification of the desired behavior of the Deployment.' },
      },
      'x-kubernetes-group-version-kind': [{ group: 'apps', kind: 'Deployment', version: 'v1' }],
    },
    'io.k8s.apimachinery.pkg.apis.meta.v1.ObjectMeta': {
      type: 'object',
      properties: {
        name: { type: 'string', description: 'Name must be unique within a namespace.' },
        labels: { type: 'object', additionalProperties: { type: 'string', default: '' }, description: 'Map of string keys and values.' },
      },
    },
    'io.k8s.api.apps.v1.DeploymentSpec': {
      type: 'object',
      required: ['selector', 'template'],
      properties: {
        replicas: { type: 'integer', format: 'int32', description: 'Number of desired pods. Defaults to 1.' },
        selector: { type: 'object' },
        strategy: {
          type: 'object',
          properties: {
            type: { type: 'string', enum: ['Recreate', 'RollingUpdate'], description: 'Type of deployment.' },
            rollingUpdate: { type: 'object', properties: { maxSurge: { 'x-kubernetes-int-or-string': true, description: 'The maximum number of pods that can be scheduled above the desired number of pods.' } } },
          },
        },
        template: { allOf: [{ $ref: '#/definitions/io.k8s.api.core.v1.PodTemplateSpec' }], default: {}, description: 'Template describes the pods that will be created.' },
      },
    },
    'io.k8s.api.core.v1.PodTemplateSpec': {
      type: 'object',
      properties: { spec: { allOf: [{ $ref: '#/definitions/io.k8s.api.core.v1.PodSpec' }], default: {} } },
    },
    'io.k8s.api.core.v1.PodSpec': {
      type: 'object',
      required: ['containers'],
      properties: {
        containers: { type: 'array', items: { allOf: [{ $ref: '#/definitions/io.k8s.api.core.v1.Container' }], default: {} }, description: 'List of containers belonging to the pod.' },
      },
    },
    'io.k8s.api.core.v1.Container': {
      type: 'object',
      required: ['name'],
      description: 'A single application container that you want to run within a pod.',
      properties: {
        name: { type: 'string', default: '', description: 'Name of the container specified as a DNS_LABEL.' },
        image: { type: 'string', description: 'Container image name. More info: https://kubernetes.io/docs/concepts/containers/images' },
        ports: { type: 'array', items: { type: 'object' } },
      },
    },
  },
}

const YAML = `apiVersion: apps/v1
kind: Deployment
metadata:
  name: api
  labels:
    app: api
spec:
  replicas: 3
  strategy:
    type: RollingUpdate
  template:
    spec:
      containers:
        - name: api
          image: ghcr.io/acme/api:v2
        - name: envoy
          image: envoy
`

const at = (needle: string, delta = 0) => YAML.indexOf(needle) + delta

describe('yamlPathAt', () => {
  it('finds keys, values and list items', () => {
    expect(yamlPathAt(YAML, at('replicas'))).toEqual(['spec', 'replicas'])
    expect(yamlPathAt(YAML, at('3\n'))).toEqual(['spec', 'replicas'])
    expect(yamlPathAt(YAML, at('app: api'))).toEqual(['metadata', 'labels', 'app'])
    expect(yamlPathAt(YAML, at('image: envoy', 3))).toEqual(['spec', 'template', 'spec', 'containers', 1, 'image'])
    // On the dash, or in the indentation: the item's first key.
    expect(yamlPathAt(YAML, at('- name: api'))).toEqual(['spec', 'template', 'spec', 'containers', 0, 'name'])
    expect(yamlPathAt(YAML, at('    type: RollingUpdate', 1))).toEqual(['spec', 'strategy', 'type'])
    expect(yamlPathAt(YAML, 0)).toEqual(['apiVersion'])
  })

  it('copes with broken YAML', () => {
    expect(yamlPathAt('spec:\n  replicas: [', 9)).toEqual(['spec', 'replicas'])
    expect(yamlPathAt('', 0)).toEqual([])
  })
})

describe('explain', () => {
  it('describes the kind at the root, with its fields', () => {
    const d = explain(SCHEMA, [])
    expect(d.description).toMatch(/^Deployment enables/)
    expect(d.fields.map((f) => `${f.name} <${f.type}>`)).toEqual(['apiVersion <string>', 'kind <string>', 'metadata <Object>', 'spec <Object>'])
  })

  it('follows refs, allOf, lists and maps', () => {
    const image = explain(SCHEMA, ['spec', 'template', 'spec', 'containers', 0, 'image'])
    expect(image).toMatchObject({ name: 'image', type: 'string', required: false })
    expect(image.description).toMatch(/^Container image name/)

    const containers = explain(SCHEMA, ['spec', 'template', 'spec', 'containers'])
    expect(containers).toMatchObject({ type: '[]Object', required: true })
    expect(containers.fields.map((f) => f.name)).toEqual(['image', 'name', 'ports'])
    expect(containers.fields.find((f) => f.name === 'name')?.required).toBe(true)

    // An item: the Container itself.
    expect(explain(SCHEMA, ['spec', 'template', 'spec', 'containers', 1]).description).toMatch(/^A single application container/)

    expect(explain(SCHEMA, ['metadata', 'labels'])).toMatchObject({ type: 'map[string]string', description: 'Map of string keys and values.' })
    expect(explain(SCHEMA, ['metadata', 'labels', 'app'])).toMatchObject({ type: 'string', path: ['metadata', 'labels', 'app'], description: 'Map of string keys and values.' })
    expect(explain(SCHEMA, ['spec', 'strategy', 'type']).enum).toEqual(['Recreate', 'RollingUpdate'])
    expect(explain(SCHEMA, ['spec', 'strategy', 'rollingUpdate', 'maxSurge']).type).toBe('IntOrString')
    expect(explain(SCHEMA, ['spec', 'replicas'])).toMatchObject({ type: 'integer', format: 'int32', required: false })
    expect(explain(SCHEMA, ['spec', 'template'])).toMatchObject({ required: true, default: undefined })
  })

  it('stops at an unknown field', () => {
    const d = explain(SCHEMA, ['spec', 'replicaz', 'x'])
    expect(d.path).toEqual(['spec'])
    expect(d.unknown).toBe('replicaz')
    // An object without a field list (free-form, or preserve-unknown-fields) knows nothing more.
    expect(explain(SCHEMA, ['spec', 'selector', 'matchLabels'])).toMatchObject({ path: ['spec', 'selector'], unknown: undefined })
  })
})

describe('helpers', () => {
  it('formats the kubectl explain path and summaries', () => {
    expect(explainPath(['spec', 'template', 'spec', 'containers', 0, 'image'])).toBe('spec.template.spec.containers.image')
    expect(summary('Number of desired pods. This is a pointer.\n\nMore.')).toBe('Number of desired pods.')
    expect(summary('x'.repeat(200), 10)).toBe('xxxxxxxxx…')
  })
})
