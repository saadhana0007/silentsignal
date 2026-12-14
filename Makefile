# Thin wrappers so `make dev` works on macOS/Linux. On Windows use the npm scripts directly.
.PHONY: setup dev dev-https demo test

setup:
	npm run setup

dev:
	npm run dev

dev-https:
	npm run dev -- --https

demo:
	npm run demo

test:
	npm test
