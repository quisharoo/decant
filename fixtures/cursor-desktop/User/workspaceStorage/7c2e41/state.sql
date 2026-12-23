CREATE TABLE ItemTable (key TEXT UNIQUE ON CONFLICT REPLACE, value BLOB);

INSERT INTO ItemTable (key, value) VALUES
('composer.composerData', CAST('{"allComposers":[{"composerId":"desktop-legacy"}]}' AS BLOB));
