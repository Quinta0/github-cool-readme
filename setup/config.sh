# shellcheck shell=bash
# Names and defaults every step uses.

TOOL_REPO="Quinta0/github-cool-readme"
REF="${COOL_README_REF:-dcded475cb975d840e4d379ed909478000e4c238}"   # the action's commit the workflow pins; move it by hand after reviewing a newer one
WORKFLOW=".github/workflows/cool-readme.yml"
CONFIG="cool-readme.yml"
OUT="stats"        # where workflows from before the cards branch commit the cards
BRANCH="cards"     # where the workflow publishes them now
SECRET="CARDS_TOKEN"
START="<!-- cool-readme:start -->"
END="<!-- cool-readme:end -->"

CARD_NAMES="summary languages contributions weekly streaks about repos downloads"
DEFAULT_CARDS="summary languages contributions weekly" # on unless cool-readme.yml says otherwise
LIST=show # the key of the list of cards: cards before v1.5, in a file setup couldn't move

# Every card is shown 400 wide, so two fit a row: every card is 450 x 219, scaled.
WIDTH=400
