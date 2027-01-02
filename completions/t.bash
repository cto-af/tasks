_tasks_complete() {
  local arg command current=${COMP_WORDS[COMP_CWORD]} i
  local -a scope=()
  for ((i=1; i<COMP_CWORD; i++)); do
    arg=${COMP_WORDS[i]}
    case "$arg" in
      -g|--global) scope+=(-g) ;;
      -C|--directory) scope+=(-C "${COMP_WORDS[++i]}") ;;
      --author|--if-version|-f|--file|--line) ((i++)) ;;
      -*) ;;
      *) command=${command:-$arg} ;;
    esac
  done
  local choices
  case "$command" in
    '') choices='add a ls list show find count edit del done rm d mv changes watch prune revision which completions install' ;;
    install) choices='-y --yes --no-vscode' ;;
    add|a)
      [[ $current == -* ]] || return
      choices='-f --file --line --batch --no-git-root' ;;
    show|edit|del|done|rm|d|mv) choices=$(t ls --ids "${scope[@]}") ;;
    *) return ;;
  esac
  COMPREPLY=( $(compgen -W "$choices" -- "$current") )
}
complete -o default -F _tasks_complete t
