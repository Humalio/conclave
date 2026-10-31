-- What a card acts on, by name, as it was when the card was made: a card about something since deleted still names it.
ALTER TABLE assistant_cards ADD COLUMN things TEXT;
