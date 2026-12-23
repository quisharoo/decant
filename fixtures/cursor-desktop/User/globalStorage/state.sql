CREATE TABLE ItemTable (key TEXT UNIQUE ON CONFLICT REPLACE, value BLOB);
CREATE TABLE cursorDiskKV (key TEXT UNIQUE ON CONFLICT REPLACE, value BLOB);

INSERT INTO ItemTable (key, value) VALUES
('workbench.panel.state', CAST('{"open":true}' AS BLOB)),
('composer.composerHeaders', CAST('{"allComposers":[{"composerId":"desktop-current","workspaceIdentifier":{"id":"3b9f20","uri":{"fsPath":"/decant-fixture/cursor-editor","scheme":"file"}}}]}' AS BLOB));

INSERT INTO cursorDiskKV (key, value) VALUES
('composerData:desktop-current', CAST('{"_v":13,"composerId":"desktop-current","name":"Rename the greeting","createdAt":1793527200000,"lastUpdatedAt":1793527290000,"unifiedMode":"agent","status":"completed","modelConfig":{"modelName":"cursor-test-model"},"fullConversationHeadersOnly":[{"bubbleId":"u1","type":1},{"bubbleId":"a1","type":2},{"bubbleId":"a2","type":2},{"bubbleId":"a3","type":2}]}' AS BLOB)),
('bubbleId:desktop-current:u1', CAST('{"type":1,"text":"Rename greeting to welcome in the demo.","createdAt":"2026-11-01T10:00:00.000Z"}' AS BLOB)),
('bubbleId:desktop-current:a1', CAST('{"type":2,"text":"","thinking":{"text":"Read the file first."},"createdAt":"2026-11-01T10:00:20.000Z","modelInfo":{"modelName":"cursor-test-model"},"toolFormerData":{"name":"read_file_v2","toolCallId":"call-read","status":"completed","params":"{\"targetFile\":\"/decant-fixture/cursor-editor/src/index.ts\"}","result":"{\"contents\":\"export const greeting = ''hello'';\"}"}}' AS BLOB)),
('bubbleId:desktop-current:a2', CAST('{"type":2,"text":"","createdAt":"2026-11-01T10:00:40.000Z","modelInfo":{"modelName":"cursor-test-model"},"toolFormerData":{"name":"mcp","toolCallId":"call-docs","status":"error","params":"{\"tools\":[{\"serverName\":\"docs\",\"name\":\"search\"}]}","rawArgs":"{\"query\":\"welcome\"}"}}' AS BLOB)),
('bubbleId:desktop-current:a3', CAST('{"type":2,"text":"Renamed greeting to welcome.","createdAt":"2026-11-01T10:01:00.000Z","modelInfo":{"modelName":"cursor-test-model"}}' AS BLOB)),
('bubbleId:desktop-current:draft', CAST('{"type":2,"text":"An abandoned draft no header lists."}' AS BLOB)),
('composerData:desktop-legacy', CAST('{"composerId":"desktop-legacy","createdAt":1793440800000,"fullConversationHeadersOnly":[{"bubbleId":"q1","type":1},{"bubbleId":"r1","type":2}],"conversationMap":{"q1":{"type":1,"text":"List the demo exports.","createdAt":"2026-10-31T10:00:00.000Z"},"r1":{"type":2,"text":"The demo exports greeting.","createdAt":"2026-10-31T10:00:30.000Z"}}}' AS BLOB)),
('composerData:desktop-empty', CAST('{"composerId":"desktop-empty","fullConversationHeadersOnly":[]}' AS BLOB));
