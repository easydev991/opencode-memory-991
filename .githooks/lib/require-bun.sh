# Общий guard хуков: без bun проверки пропускаются (warn + skip).
if ! command -v bun >/dev/null 2>&1; then
  echo "Предупреждение: bun не найден, проверка пропущена (https://bun.sh)." >&2
  exit 0
fi
