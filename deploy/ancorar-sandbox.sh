#!/usr/bin/env bash
# Protege a imagem do sandbox contra limpezas automáticas de imagens.
#   sudo bash /opt/super-factory/deploy/ancorar-sandbox.sh [imagem]
# Limpezas como `docker image prune -af` (há VPS que já vêm com um cron assim) apagam toda imagem
# que nenhum container usa, e a do sandbox só é usada durante um card. Este script deixa um
# container âncora parado de propósito em `sleep infinity`, sem rede, sem capacidades, só leitura,
# com 16 MB de memória no máximo: enquanto ele existir, o prune não apaga a imagem.
# Idempotente: se a âncora já aponta para a imagem atual, não faz nada. Se a imagem foi
# reconstruída, troca a âncora (e a imagem antiga fica livre para a limpeza). Não falha se a
# imagem não existe: avisa e sai com 0, para não travar o atualizar.sh.
# Não mexe em nenhum outro projeto nem no cron da VPS.
set -euo pipefail
PASTA="${PASTA:-/opt/super-factory}"
ANCORA="${ANCORA:-super-factory-sandbox-ancora}"
IMAGEM="${1:-}"
if [ -z "$IMAGEM" ] && [ -f "$PASTA/.env" ]; then
  IMAGEM="$(grep -E '^SUPER_FACTORY_SANDBOX_IMAGE=' "$PASTA/.env" | tail -1 | cut -d= -f2- | tr -d "\"' " || true)"
fi
case "$IMAGEM" in -h|--help) sed -n '2,11p' "$0"; exit 0 ;; esac
command -v docker >/dev/null || { echo "✗ Docker não encontrado."; exit 1; }
if [ -z "$IMAGEM" ]; then
  echo "• Sem SUPER_FACTORY_SANDBOX_IMAGE no .env: a Factory usa a imagem padrão, nada para ancorar."
  exit 0
fi

ID_DA_IMAGEM="$(docker image inspect -f '{{.Id}}' "$IMAGEM" 2>/dev/null || true)"
if [ -z "$ID_DA_IMAGEM" ]; then
  echo "⚠ A imagem $IMAGEM não existe neste servidor. Reconstrua: sudo bash $PASTA/deploy/construir-sandbox.sh"
  exit 0
fi

ID_DA_ANCORA="$(docker inspect -f '{{.Image}}' "$ANCORA" 2>/dev/null || true)"
RODANDO="$(docker inspect -f '{{.State.Running}}' "$ANCORA" 2>/dev/null || true)"
if [ "$ID_DA_ANCORA" = "$ID_DA_IMAGEM" ] && [ "$RODANDO" = true ]; then
  echo "✓ Âncora $ANCORA já protege $IMAGEM."
  exit 0
fi

docker rm -f "$ANCORA" >/dev/null 2>&1 || true
docker run -d --name "$ANCORA" \
  --restart unless-stopped \
  --network none --read-only --cap-drop ALL --security-opt no-new-privileges \
  --memory 16m --cpus 0.05 --pids-limit 8 \
  --label super-factory.papel=ancora-do-sandbox \
  --entrypoint sleep "$IMAGEM" infinity >/dev/null
echo "✓ Âncora $ANCORA criada: a limpeza de imagens não apaga mais $IMAGEM."
