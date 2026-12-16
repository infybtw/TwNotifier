.DEFAULT_GOAL := help
.PHONY: help dev dev-docker down deploy

DEV_ARGS ?=
ANSIBLE_ARGS ?=

help: ## Показать доступные команды
	@awk 'BEGIN {FS = ":.*## "} /^[a-zA-Z0-9_-]+:.*## / {printf "  \033[36m%-14s\033[0m %s\n", $$1, $$2}' $(MAKEFILE_LIST)

dev: ## Запустить dev локально (PostgreSQL/NATS/twitch-mock в Docker, сервисы через Bun)
	bun dev $(DEV_ARGS)

dev-docker: ## Запустить весь dev-стек в Docker
	bun dev --docker-only

down: ## Остановить и удалить все dev-контейнеры этого проекта
	bun run down

deploy: ## Задеплоить проект через Ansible
	cd deploy/ansible && ansible-playbook twn-deploy.yaml -K $(if $(wildcard .vault_pass),,--ask-vault-pass) --limit prod

edit-vault:
	cd deploy/ansible && ansible-vault edit vault.yaml
