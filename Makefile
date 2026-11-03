# kilo2api deployment helpers.
#
# First deploy on a server:   make setup && make up
# Update after git push:      make deploy
# Optional boot persistence:  make install-systemd   (then use systemctl, not start/stop)

SHELL := /bin/bash
NODE  ?= node
RUN   := .run
PID   := $(RUN)/kilo2api.pid
LOG   := $(RUN)/control.log
envget = $(shell v=$$(sed -n 's/^$(1)=//p' .env 2>/dev/null | tail -1); echo $${v:-$(2)})
PORT   = $(call envget,PORT,8790)
HOST   = $(call envget,HOST,127.0.0.1)
SERVICE := kilo2api

.DEFAULT_GOAL := help
.PHONY: container-up container-down container-restart container-logs container-deploy help check setup env deps vendor image runtime-up runtime-down up down start stop restart status logs health test deploy install-systemd uninstall-systemd

help: ## Show available targets
	@grep -E '^[a-zA-Z_-]+:.*?## ' $(MAKEFILE_LIST) | awk -F':.*?## ' '{printf "  \033[36m%-18s\033[0m %s\n", $$1, $$2}'

check: ## Verify node >= 24, npm, docker, openssl
	@$(NODE) -e 'const [m]=process.versions.node.split(".").map(Number); if (m < 24) { console.error("Node >= 24 required, found " + process.version); process.exit(1) }'
	@command -v npm >/dev/null || { echo "npm not found"; exit 1; }
	@docker info >/dev/null 2>&1 || { echo "docker not available (daemon running? user in docker group?)"; exit 1; }
	@docker compose version >/dev/null 2>&1 || { echo "docker compose plugin not found"; exit 1; }
	@command -v openssl >/dev/null || { echo "openssl not found"; exit 1; }
	@echo "environment OK"

setup: check env deps vendor image ## One-time: .env, npm deps, Kilo binary, runtime image

env: ## Create .env with random secrets if missing
	@scripts/init-env.sh
	@mkdir -p runtime-data/kilo

deps: ## Install npm dependencies (production + test tooling from lockfile)
	npm ci

vendor: ## Download Kilo linux binary into runtime/vendor (skips if present)
	@if [ -n "$$(ls -A runtime/vendor/kilo 2>/dev/null)" ] && [ -f runtime/vendor/ca-certificates.crt ]; then echo "runtime/vendor present (rm -rf runtime/vendor to refresh)"; else scripts/vendor-kilo.sh; fi

image: ## Build the kilo2api-runtime:latest image
	docker compose build

runtime-up: ## Start the shared Kilo runtime container
	@mkdir -p runtime-data/kilo
	docker compose up -d

runtime-down: ## Stop the shared Kilo runtime container
	docker compose down

up: runtime-up start ## Start runtime container + control API

down: stop runtime-down ## Stop control API + runtime container

start: ## Start control API in background (pid in .run/)
	@mkdir -p $(RUN)
	@if [ -f $(PID) ] && kill -0 $$(cat $(PID)) 2>/dev/null; then echo "already running (pid $$(cat $(PID)))"; exit 0; fi
	@test -f .env || { echo ".env missing; run make env"; exit 1; }
	@nohup $(NODE) --env-file=.env control/server.mjs >> $(LOG) 2>&1 & echo $$! > $(PID)
	@for i in $$(seq 1 40); do \
	  if curl -s -o /dev/null http://$(HOST):$(PORT)/console/; then echo "started (pid $$(cat $(PID))) on http://$(HOST):$(PORT)"; exit 0; fi; \
	  kill -0 $$(cat $(PID)) 2>/dev/null || { echo "control API exited; last log lines:"; tail -20 $(LOG); rm -f $(PID); exit 1; }; \
	  sleep 0.5; done; echo "started (pid $$(cat $(PID))) but not answering yet; see make logs"

stop: ## Stop control API (account runtime containers are cleaned up on exit)
	@if [ -f $(PID) ] && kill -0 $$(cat $(PID)) 2>/dev/null; then \
	  kill $$(cat $(PID)); for i in $$(seq 1 40); do kill -0 $$(cat $(PID)) 2>/dev/null || break; sleep 0.5; done; \
	  kill -0 $$(cat $(PID)) 2>/dev/null && { echo "still running after 20s; not forcing"; exit 1; }; echo "stopped"; \
	else echo "not running"; fi
	@rm -f $(PID)

restart: stop start ## Restart control API

status: ## Show control API and container status
	@if [ -f $(PID) ] && kill -0 $$(cat $(PID)) 2>/dev/null; then echo "control API: running (pid $$(cat $(PID)))"; else echo "control API: stopped"; fi
	@docker ps --filter name=kilo2api --format '  {{.Names}}\t{{.Status}}'

logs: ## Follow control API log
	@tail -n 100 -f $(LOG)

health: ## Query /health (runtime reachability)
	@curl -sS http://$(HOST):$(PORT)/health; echo

test: ## Run offline unit tests
	npm test

deploy: ## git pull, refresh deps/image, restart everything
	git pull --ff-only
	npm ci
	$(MAKE) vendor image runtime-up restart

container-up: ## Run runtime + control API both as containers (alternative to start/systemd)
	@test -f .env || { echo ".env missing; run make env"; exit 1; }
	@mkdir -p runtime-data/kilo
	KILO2API_ROOT=$(CURDIR) docker compose --profile control up -d --build

container-down: ## Stop the containerized control API and runtime
	KILO2API_ROOT=$(CURDIR) docker compose --profile control down

container-restart: ## Restart the containerized control API (account runtimes are recreated on demand)
	KILO2API_ROOT=$(CURDIR) docker compose --profile control restart control

container-logs: ## Follow the containerized control API log
	docker logs -f --tail 100 kilo2api-control

container-deploy: ## git pull, rebuild images, restart containers
	git pull --ff-only
	$(MAKE) vendor
	KILO2API_ROOT=$(CURDIR) docker compose --profile control up -d --build

install-systemd: ## Install a systemd unit for the control API (needs sudo)
	@test -f .env || { echo ".env missing; run make env"; exit 1; }
	@$(MAKE) --no-print-directory stop >/dev/null || true
	@printf '%s\n' \
	  '[Unit]' 'Description=kilo2api control API' 'After=network-online.target docker.service' 'Wants=network-online.target' 'Requires=docker.service' '' \
	  '[Service]' 'Type=simple' "User=$$(id -un)" "WorkingDirectory=$(CURDIR)" \
	  "ExecStartPre=/usr/bin/env docker compose -f $(CURDIR)/docker-compose.yml up -d" \
	  "ExecStart=$$(command -v $(NODE)) --env-file=.env control/server.mjs" \
	  'Restart=on-failure' 'RestartSec=5' 'KillSignal=SIGTERM' 'TimeoutStopSec=30' '' \
	  '[Install]' 'WantedBy=multi-user.target' | sudo tee /etc/systemd/system/$(SERVICE).service >/dev/null
	sudo systemctl daemon-reload
	sudo systemctl enable --now $(SERVICE)
	@echo "installed; use: sudo systemctl {status,restart,stop} $(SERVICE) / journalctl -u $(SERVICE) -f"

uninstall-systemd: ## Remove the systemd unit
	-sudo systemctl disable --now $(SERVICE)
	sudo rm -f /etc/systemd/system/$(SERVICE).service
	sudo systemctl daemon-reload
