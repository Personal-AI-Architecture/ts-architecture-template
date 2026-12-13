# Contributing to ts-architecture-template

Thank you for contributing to this contract-first TypeScript architecture template.

## Scope

This repository is implementation-first and focuses on a reusable scaffold for:

- Gateway, Agent Loop (`src/agent-loop` path), memory, and auth component boundaries
- OpenAPI/JSON Schema contract alignment
- Conformance and lock-in guardrails
- Local onboarding and acceptance flows

## How to Contribute

1. Fork the repository.
2. Create a branch from `main`.
3. Make focused, minimal changes tied to one purpose.
4. Run the project checks locally.
5. Open a pull request with a clear summary and rationale.

## Local Validation Checklist

Run these before opening a PR:

```bash
npm ci
npm run check:paa
npm run check
npm run check:conformance
npm run acceptance:check
```

Link to the relevant [PAA v1.1 criteria and proof routes](https://github.com/Personal-AI-Architecture/the-architecture/blob/v1.1/conformance/acceptance-criteria.md)
in the pull request. Record each exercised criterion as passed or failed and
identify criteria awaiting evidence. Apply the upstream [lock-in gate](https://github.com/Personal-AI-Architecture/the-architecture/blob/v1.1/conformance/lockin-gate.md)
before review and the [lock-in audit](https://github.com/Personal-AI-Architecture/the-architecture/blob/v1.1/conformance/lockin-audit.md)
before a release.

## Pull Request Guidance

- Keep changes small and reviewable.
- Prefer config-driven behavior over hard-coded provider logic.
- Preserve the pinned PAA contracts. Record intentional template differences in the [compatibility policy](docs/paa-compatibility.md).
- Update documentation and proof alongside behavior changes. Link the reviewed upstream spec, affected contracts and proof route when updating the pin.

Propose changes to the architecture in its [source repository](https://github.com/Personal-AI-Architecture/the-architecture).
Start with the spec. A contract change needs compatible consumer templates and
conformance tests with stable IDs before acceptance.

## Discussion and Feedback

- Issues: https://github.com/Personal-AI-Architecture/ts-architecture-template/issues
- Forum: https://community.braindrive.ai/c/personal-ai-architecture/39

## License

By contributing, you agree your contributions are licensed under the repository MIT License.
