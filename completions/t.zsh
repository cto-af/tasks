_tasks_complete() {
  local cmd i
  local -a scope ids
  for ((i=2; i<CURRENT; i++)); do
    case "$words[i]" in
      -g|--global) scope+=(-g) ;;
      -C|--directory) scope+=(-C "$words[++i]") ;;
      --author|--if-version|-f|--file|--line) ((i++)) ;;
      -*) ;;
      *) cmd=${cmd:-$words[i]} ;;
    esac
  done
  case "$cmd" in
    '') compadd add a ls list show find count edit del done rm d mv changes watch prune revision which completions install ;;
    install) compadd -- -y --yes --no-vscode ;;
    add|a)
      case "$words[CURRENT-1]" in
        -f|--file) _files ;;
        *) compadd -- -f --file --line --batch --no-git-root ;;
      esac ;;
    show|edit|del|done|rm|d|mv)
      ids=("${(@f)$(t ls --ids "${scope[@]}")}")
      compadd -a ids ;;
  esac
}
compdef _tasks_complete t
